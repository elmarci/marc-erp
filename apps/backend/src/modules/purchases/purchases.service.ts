import { prisma } from '../../database/client';
import { NotFoundError, BusinessError } from '../../utils/errors';
import { treasuryService, methodToAccount } from '../treasury/treasury.service';
import { payerLedgerService } from './payer-ledger.service';
import { emitEvent } from '../../config/socket';
import { getAccountingState, getAgingBucket, emptyAgingSummary, type AgingBucket } from './purchase-state.util';
import { inventoryAlertsService } from '../inventory/inventory-alerts.service';
import type { Prisma, PurchaseOrderStatus } from '@prisma/client';
import { getSettingValues } from '../../utils/settings';
import { purchaseTaxFactor, purchaseTotals, round2, round4, weightedAverageCost } from '../../utils/costing';
import {
  formatDocument, isValidRuc, normalizeDocNumber, normalizeSeries, parseLegacyDocument,
} from '../../utils/supplier-doc';

export const SUPPLIER_DOC_TYPES = [
  'FACTURA', 'BOLETA', 'TICKET', 'NOTA_VENTA', 'RECIBO_SERVICIO', 'RECIBO_HONORARIOS', 'OTHER',
] as const;
export type SupplierDocTypeValue = typeof SUPPLIER_DOC_TYPES[number];

// Comprobante que entregó el proveedor. `text` es el campo libre de antes
// ("F001-123"): si no llegan serie y número, se intenta leer de ahí.
export interface SupplierDocInput {
  docType?: SupplierDocTypeValue | null;
  docSeries?: string | null;
  docNumber?: string | null;
  docIssueDate?: Date | null;
  text?: string | null;
  // RUC para guardar en el proveedor si todavía no lo tiene (factura).
  supplierTaxId?: string | null;
  // A nombre de quién sale el comprobante.
  consigneeId?: string | null;
}

interface DirectPurchaseItemInput {
  productId: string;
  quantity: number;
  unitCost: number;
  isBonus?: boolean;
  batchNumber?: string;
  expiryDate?: Date;
  supplierSku?: string;
  unitsPerPack?: number;
  // Precio pagado por unidad sin contar lo que vino de regalo en la misma línea.
  listUnitCost?: number;
}

export interface PurchasePaymentLeg {
  amount: number;
  method: string;
  // Solo aplica con method === 'CASH': si viene una sesión de caja abierta,
  // el dinero sale del cajón físico de esa caja (afecta su arqueo). Si se
  // omite, sale de Caja General (Treasury) — igual que antes de esta función.
  cashSessionId?: string;
}

interface PurchasePaymentInput {
  paid: boolean;
  legs?: PurchasePaymentLeg[];
}

export class PurchasesService {
  /**
   * Valida el comprobante y devuelve los campos a guardar en la compra.
   * Una factura exige serie, número y proveedor con RUC; el mismo
   * comprobante del mismo proveedor no se puede registrar dos veces.
   */
  private async resolveSupplierDoc(
    tx: Prisma.TransactionClient | typeof prisma,
    supplierId: string,
    doc: SupplierDocInput | undefined,
    excludeOrderId?: string,
  ) {
    if (!doc) return {};
    if (doc.consigneeId && !(await tx.consignee.findFirst({ where: { id: doc.consigneeId, isActive: true } }))) {
      throw new NotFoundError('Consignatario');
    }
    let series = normalizeSeries(doc.docSeries);
    let number = normalizeDocNumber(doc.docNumber);
    let type = doc.docType ?? null;
    if (!series && !number && doc.text) {
      const parsed = parseLegacyDocument(doc.text);
      if (parsed) {
        series = parsed.series;
        number = parsed.number;
        if (!type) type = parsed.series.startsWith('F') ? 'FACTURA' : parsed.series.startsWith('B') ? 'BOLETA' : null;
      }
    }

    // El RUC viene del proveedor y se puede corregir en la compra: si cambia,
    // se guarda en el proveedor.
    const typedTaxId = doc.supplierTaxId?.trim() || null;
    if (typedTaxId) {
      const current = await tx.supplier.findUnique({ where: { id: supplierId }, select: { taxId: true } });
      if (typedTaxId !== (current?.taxId ?? '')) {
        if (!isValidRuc(typedTaxId)) throw new BusinessError('El RUC del proveedor no es válido: revisa los 11 dígitos.');
        const taken = await tx.supplier.findFirst({ where: { taxId: typedTaxId, deletedAt: null, NOT: { id: supplierId } } });
        if (taken) throw new BusinessError(`Ese RUC ya es del proveedor ${taken.businessName}.`);
        await tx.supplier.update({ where: { id: supplierId }, data: { taxId: typedTaxId } });
      }
    }

    if (type === 'FACTURA') {
      if (!series || !number) throw new BusinessError('Para una factura escribe la serie y el número (ej. F001 y 123).');
      const supplier = await tx.supplier.findUnique({ where: { id: supplierId }, select: { taxId: true } });
      const newTaxId = doc.supplierTaxId?.trim() || null;
      if (!isValidRuc(supplier?.taxId)) {
        if (!newTaxId) {
          throw new BusinessError(supplier?.taxId
            ? `El RUC guardado del proveedor (${supplier.taxId}) no es válido. Escribe el RUC correcto de la factura.`
            : 'Para registrar una factura el proveedor necesita su RUC.');
        }
        if (!isValidRuc(newTaxId)) throw new BusinessError('El RUC del proveedor no es válido: revisa los 11 dígitos.');
        const taken = await tx.supplier.findFirst({ where: { taxId: newTaxId, deletedAt: null, NOT: { id: supplierId } } });
        if (taken) throw new BusinessError(`Ese RUC ya es del proveedor ${taken.businessName}.`);
        await tx.supplier.update({ where: { id: supplierId }, data: { taxId: newTaxId } });
      }
    }

    if (series && number) {
      const dup = await tx.purchaseOrder.findFirst({
        where: {
          supplierId, docSeries: series, docNumber: number, voidedAt: null,
          ...(excludeOrderId ? { NOT: { id: excludeOrderId } } : {}),
        },
        select: { orderNumber: true },
      });
      if (dup) throw new BusinessError(`Ese comprobante ya está registrado en la compra ${dup.orderNumber}.`);
    }

    const text = formatDocument(series, number) ?? (doc.text?.trim() || null);
    return {
      docType: type,
      docSeries: series,
      docNumber: number,
      docIssueDate: doc.docIssueDate ?? null,
      supplierInvoice: text,
      // Si no viene en el pedido, se deja el que tenía.
      ...(doc.consigneeId !== undefined ? { consigneeId: doc.consigneeId } : {}),
    };
  }

  /** Corrige o completa el comprobante de una compra ya registrada. */
  async updateDocument(orderId: string, doc: SupplierDocInput) {
    const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError('Orden de compra');
    if (order.voidedAt) throw new BusinessError('Esta compra está anulada.');
    await prisma.$transaction(async (tx) => {
      const fields = await this.resolveSupplierDoc(tx, order.supplierId, doc, orderId);
      await tx.purchaseOrder.update({ where: { id: orderId }, data: fields });
    });
    return this.getOrder(orderId);
  }

  private async nextOrderNumber(): Promise<string> {
    const count = await prisma.purchaseOrder.count();
    return `OC-${String(count + 1).padStart(6, '0')}`;
  }

  private buildOrdersWhere(filters: {
    status?: string; supplierId?: string; payerId?: string; paymentStatus?: string;
    search?: string; dateFrom?: Date; dateTo?: Date; dueFrom?: Date; dueTo?: Date;
    amountMin?: number; amountMax?: number; onlyPending?: boolean; methodUsed?: string; consigneeId?: string;
  }): Prisma.PurchaseOrderWhereInput {
    const where: Prisma.PurchaseOrderWhereInput = {};
    if (filters.status) where.status = filters.status as PurchaseOrderStatus;
    if (filters.supplierId) where.supplierId = filters.supplierId;
    if (filters.payerId) where.payerId = filters.payerId;
    if (filters.consigneeId) where.consigneeId = filters.consigneeId === 'none' ? null : filters.consigneeId;
    if (filters.paymentStatus) where.paymentStatus = filters.paymentStatus as never;
    if (filters.dateFrom || filters.dateTo) {
      where.createdAt = {
        ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
        ...(filters.dateTo ? { lte: filters.dateTo } : {}),
      };
    }
    if (filters.dueFrom || filters.dueTo) {
      where.dueDate = {
        ...(filters.dueFrom ? { gte: filters.dueFrom } : {}),
        ...(filters.dueTo ? { lte: filters.dueTo } : {}),
      };
    }
    if (filters.amountMin != null || filters.amountMax != null) {
      where.totalAmount = {
        ...(filters.amountMin != null ? { gte: filters.amountMin } : {}),
        ...(filters.amountMax != null ? { lte: filters.amountMax } : {}),
      };
    }
    if (filters.onlyPending) {
      where.paidAmount = { lt: prisma.purchaseOrder.fields.totalAmount };
      where.voidedAt = null;
    }
    if (filters.methodUsed === 'CREDITO_PAGADOR') {
      where.payerAmount = { gt: 0 };
    } else if (filters.methodUsed === 'MIXTO') {
      where.AND = [{ payerAmount: { gt: 0 } }, { payments: { some: {} } }];
    } else if (filters.methodUsed === 'SIN_PAGO') {
      where.paidAmount = 0;
    } else if (filters.methodUsed) {
      where.payments = { some: { method: filters.methodUsed as never } };
    }
    if (filters.search) {
      where.OR = [
        { orderNumber: { contains: filters.search, mode: 'insensitive' } },
        { supplierInvoice: { contains: filters.search, mode: 'insensitive' } },
        { supplier: { businessName: { contains: filters.search, mode: 'insensitive' } } },
      ];
    }
    return where;
  }

  async listOrders(filters: {
    status?: string; supplierId?: string; payerId?: string; paymentStatus?: string;
    search?: string; dateFrom?: Date; dateTo?: Date; dueFrom?: Date; dueTo?: Date;
    amountMin?: number; amountMax?: number; onlyPending?: boolean; methodUsed?: string; consigneeId?: string;
    page: number; limit: number; sortBy?: 'createdAt' | 'totalAmount' | 'orderNumber'; sortOrder?: 'asc' | 'desc';
  }) {
    const where = this.buildOrdersWhere(filters);
    const sortBy = filters.sortBy ?? 'createdAt';
    const sortOrder = filters.sortOrder ?? 'desc';

    // Las anuladas se listan, pero no suman a lo comprado.
    const counted: Prisma.PurchaseOrderWhereInput = filters.status === 'CANCELLED' ? where : { AND: [where, { status: { not: 'CANCELLED' } }] };
    const everyone = this.buildOrdersWhere({ ...filters, consigneeId: undefined });

    const [data, total, aggregate, byConsignee] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where,
        include: {
          supplier: { select: { businessName: true } },
          consignee: { select: { name: true } },
          user: { select: { firstName: true, lastName: true } },
          _count: { select: { items: true } },
        },
        orderBy: { [sortBy]: sortOrder },
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.purchaseOrder.count({ where }),
      prisma.purchaseOrder.aggregate({ where: counted, _sum: { totalAmount: true, paidAmount: true } }),
      // Cuánto se compró a nombre de cada uno, con los demás filtros puestos.
      prisma.purchaseOrder.groupBy({
        by: ['consigneeId'], where: { AND: [everyone, { status: { not: 'CANCELLED' } }] },
        _sum: { totalAmount: true }, _count: { _all: true },
      }),
    ]);

    return {
      data: data.map((o) => ({ ...o, accountingState: getAccountingState(o) })),
      pagination: { page: filters.page, limit: filters.limit, total, totalPages: Math.ceil(total / filters.limit) },
      totals: {
        totalAmount: Number(aggregate._sum.totalAmount ?? 0),
        paidAmount: Number(aggregate._sum.paidAmount ?? 0),
      },
      byConsignee: byConsignee.map((g) => ({
        consigneeId: g.consigneeId, totalAmount: Number(g._sum.totalAmount ?? 0), count: g._count._all,
      })),
    };
  }

  // Mismos filtros que listOrders(), sin paginar — para exportar a Excel.
  async exportOrders(filters: {
    status?: string; supplierId?: string; payerId?: string; paymentStatus?: string;
    search?: string; dateFrom?: Date; dateTo?: Date; dueFrom?: Date; dueTo?: Date;
    amountMin?: number; amountMax?: number; onlyPending?: boolean; methodUsed?: string; consigneeId?: string;
  }) {
    const where = this.buildOrdersWhere(filters);

    return prisma.purchaseOrder.findMany({
      where,
      include: {
        supplier: { select: { businessName: true } },
        consignee: { select: { name: true, documentNumber: true } },
        user: { select: { firstName: true, lastName: true } },
        _count: { select: { items: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Saldo consolidado: Caja Efectivo/Yape/Plin + total por pagar a
  // proveedores + total por pagar a pagadores, en una sola vista.
  async getDashboard() {
    const [treasuryBalances, payableSummary, payers] = await Promise.all([
      treasuryService.getBalances(),
      this.getPayableSummary(),
      this.listPayers(),
    ]);
    return {
      treasury: treasuryBalances,
      payableToSuppliers: payableSummary.grandTotal,
      payableToPayers: payers.reduce((s, p) => s + p.totalOwed, 0),
    };
  }

  // Liquidación consolidada de pagos a un proveedor en un rango de fechas —
  // agrupa todos los SupplierPayment (uno por cada vez que se pagó una OC)
  // para poder entregarle al proveedor un resumen de lo que se le ha pagado.
  async getSupplierSettlement(filters: { supplierId: string; dateFrom?: Date; dateTo?: Date }) {
    const supplier = await prisma.supplier.findUnique({ where: { id: filters.supplierId } });
    if (!supplier) throw new NotFoundError('Proveedor');

    const payments = await prisma.supplierPayment.findMany({
      where: {
        purchaseOrder: { supplierId: filters.supplierId },
        ...(filters.dateFrom || filters.dateTo
          ? { paidAt: { ...(filters.dateFrom ? { gte: filters.dateFrom } : {}), ...(filters.dateTo ? { lte: filters.dateTo } : {}) } }
          : {}),
      },
      include: {
        purchaseOrder: { select: { orderNumber: true, totalAmount: true, supplierInvoice: true } },
        user: { select: { firstName: true, lastName: true } },
        cashSession: { select: { cashRegister: { select: { name: true } } } },
      },
      orderBy: { paidAt: 'asc' },
    });

    const totalsByMethod: Record<string, number> = {};
    let grandTotal = 0;
    for (const p of payments) {
      const amount = Number(p.amount);
      // El efectivo se separa: caja del día (CASH_DAY) o Caja General (CASH).
      const key = p.method === 'CASH' && p.cashSessionId ? 'CASH_DAY' : p.method;
      totalsByMethod[key] = (totalsByMethod[key] ?? 0) + amount;
      grandTotal += amount;
    }

    return {
      supplier: { id: supplier.id, businessName: supplier.businessName, taxId: supplier.taxId },
      payments: payments.map((p) => ({
        id: p.id,
        paidAt: p.paidAt,
        amount: Number(p.amount),
        method: p.method,
        cashRegisterName: p.cashSession?.cashRegister.name ?? null,
        reference: p.reference,
        notes: p.notes,
        orderNumber: p.purchaseOrder.orderNumber,
        orderTotal: Number(p.purchaseOrder.totalAmount),
        supplierInvoice: p.purchaseOrder.supplierInvoice,
        user: `${p.user.firstName} ${p.user.lastName}`,
      })),
      totalsByMethod,
      grandTotal,
      count: payments.length,
    };
  }

  async getOrder(id: string) {
    const order = await prisma.purchaseOrder.findUnique({
      where: { id },
      include: {
        supplier: true,
        payer: { select: { id: true, name: true, phone: true } },
        consignee: { select: { id: true, name: true, documentNumber: true } },
        user: { select: { firstName: true, lastName: true } },
        approvedBy: { select: { firstName: true, lastName: true } },
        voidedBy: { select: { firstName: true, lastName: true } },
        items: {
          include: { product: { select: { id: true, name: true, barcode: true, currentStock: true, trackExpiry: true } } },
        },
        receipts: {
          include: { items: true },
          orderBy: { createdAt: 'desc' },
        },
        payments: { include: { reversedBy: { select: { firstName: true, lastName: true } }, cashSession: { select: { cashRegister: { select: { name: true } } } }, }, orderBy: { paidAt: 'desc' } },
        payerRepayments: { include: { reversedBy: { select: { firstName: true, lastName: true } }, cashSession: { select: { cashRegister: { select: { name: true } } } }, }, orderBy: { paidAt: 'desc' } },
        supplierReturns: {
          include: {
            items: { include: { product: { select: { id: true, name: true } } } },
            user: { select: { firstName: true, lastName: true } },
            voidedBy: { select: { firstName: true, lastName: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!order) throw new NotFoundError('Orden de compra');
    return { ...order, accountingState: getAccountingState(order) };
  }

  /**
   * Última compra vigente a un proveedor, para repetirla en Registrar compra.
   * Una línea por producto (gana la pagada sobre la bonificación) y sin los
   * productos que ya no están a la venta.
   */
  async getLastPurchase(supplierId: string) {
    const order = await prisma.purchaseOrder.findFirst({
      where: { supplierId, voidedAt: null, status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] } },
      orderBy: [{ receivedDate: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      include: {
        items: {
          where: { receivedQty: { gt: 0 }, product: { deletedAt: null, status: 'ACTIVE', isMiscItem: false } },
          include: { product: { select: { id: true, name: true, isBulk: true, bulkUnit: true, trackExpiry: true, packSize: true, costPrice: true } } },
          orderBy: { isBonus: 'asc' },
        },
      },
    });
    if (!order) return null;
    const seen = new Set<string>();
    const items = order.items.filter((i) => !seen.has(i.productId) && seen.add(i.productId)).map((i) => ({
      product: { ...i.product, costPrice: Number(i.product.costPrice) },
      quantity: Number(i.receivedQty),
      unitCost: Number(i.unitCost),
      isBonus: i.isBonus,
    }));
    return { orderNumber: order.orderNumber, date: order.receivedDate ?? order.createdAt, igvIncluded: order.igvIncluded, items };
  }

  async createOrder(userId: string, data: {
    supplierId: string;
    expectedDate?: Date;
    notes?: string;
    supplierInvoice?: string;
    doc?: SupplierDocInput;
    includeTax?: boolean;
    perceptionAmount?: number;
    items: Array<{ productId: string; orderedQty: number; unitCost: number }>;
  }) {
    const supplier = await prisma.supplier.findFirst({ where: { id: data.supplierId, deletedAt: null } });
    if (!supplier) throw new NotFoundError('Proveedor');
    await this.assertNoMiscItem(data.items.map(i => i.productId));

    let linesTotal = 0;
    for (const item of data.items) {
      linesTotal += item.orderedQty * item.unitCost;
    }
    // "Afecto a IGV": los costos ya traen el IGV; solo se calcula lo que va
    // dentro para llevar la cuenta. La percepción se suma a lo que se paga.
    const igvIncluded = !!data.includeTax;
    const { subtotal, taxAmount, totalAmount } = purchaseTotals(linesTotal, { igvIncluded, perception: data.perceptionAmount });
    const docFields = await this.resolveSupplierDoc(
      prisma, data.supplierId,
      data.doc ?? (data.supplierInvoice ? { text: data.supplierInvoice } : undefined),
    );

    // Flujo simple: la orden nace "Pedida" y se puede recibir de inmediato.
    const order = await prisma.purchaseOrder.create({
      data: {
        orderNumber: await this.nextOrderNumber(),
        supplierId: data.supplierId,
        userId,
        expectedDate: data.expectedDate,
        notes: data.notes,
        ...docFields,
        status: 'SENT',
        subtotal,
        taxAmount,
        totalAmount,
        igvIncluded,
        perceptionAmount: round2(data.perceptionAmount ?? 0),
        items: {
          create: data.items.map(i => ({
            productId: i.productId,
            orderedQty: i.orderedQty,
            unitCost: i.unitCost,
            subtotal: i.orderedQty * i.unitCost,
          })),
        },
      },
      include: {
        supplier: { select: { businessName: true } },
        items: { include: { product: { select: { name: true } } } },
      },
    });

    // Registra/actualiza el catálogo del proveedor con el precio cotizado,
    // para que el sistema ya sepa que este proveedor vende estos productos
    // aunque la orden todavía no se haya recibido.
    await Promise.all(data.items.map(i => this.trackSupplierProduct(data.supplierId, i.productId, i.unitCost)));

    return order;
  }

  /**
   * Aplica un pago (parcial o total) contra el saldo pendiente de una compra
   * ya recibida, en la misma transacción — así el dinero sale de la cuenta
   * correcta en el momento exacto en que realmente se le paga al proveedor,
   * no cuando se registra la mercadería.
   *
   * Cada "leg" retira de una fuente distinta: si es efectivo y trae una
   * sesión de caja abierta, sale del cajón físico de esa caja (afecta su
   * arqueo del día); si no, sale de Caja General (Treasury). Esto permite
   * pagar todo desde la caja del día, todo desde Caja General, o fraccionado
   * entre ambas y distintos métodos (efectivo/Yape/Plin) a la vez.
   */
  private async applyPurchasePaymentLegs(
    tx: Prisma.TransactionClient,
    orderId: string,
    totalAmount: number,
    legs: PurchasePaymentLeg[],
    userId: string,
    description: string,
    extra?: { reference?: string; notes?: string },
  ) {
    const amount = legs.reduce((sum, l) => sum + l.amount, 0);
    if (amount <= 0) return;

    for (const leg of legs) {
      if (leg.amount <= 0) continue;

      let cashSession = null;
      if (leg.method === 'CASH' && leg.cashSessionId) {
        cashSession = await tx.cashSession.findFirst({ where: { id: leg.cashSessionId, status: 'OPEN' } });
      }

      if (cashSession) {
        await tx.cashMovement.create({
          data: {
            cashSessionId: cashSession.id, type: 'WITHDRAWAL', amount: leg.amount, reason: description,
            referenceType: 'PURCHASE', referenceId: orderId,
          },
        });
      } else {
        await treasuryService.recordMovementInTx(
          tx, 'WITHDRAWAL', leg.amount, description, userId, 'PURCHASE', orderId, methodToAccount(leg.method),
        );
      }

      // Se registra también como SupplierPayment (batchId null = pago de una
      // sola orden, mismo criterio que payOrder/payToSupplier) para que este
      // pago al crear/recibir la compra quede trazable igual que un pago
      // "por monto" hecho después — de ahí sale el filtro "método usado" y
      // el historial de recentPayments del estado de cuenta.
      await tx.supplierPayment.create({
        data: {
          purchaseOrderId: orderId, userId, amount: leg.amount, method: leg.method as never,
          reference: extra?.reference, notes: extra?.notes ?? description, cashSessionId: cashSession?.id ?? null,
        },
      });
    }

    const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
    const newPaidAmount = Number(order.paidAmount) + amount;
    const newStatus = newPaidAmount >= totalAmount - 0.009 ? 'PAID' : newPaidAmount > 0 ? 'PARTIAL' : 'CREDIT';

    await tx.purchaseOrder.update({
      where: { id: orderId },
      data: { paidAmount: newPaidAmount, paymentStatus: newStatus },
    });
  }

  /**
   * Reparte un monto (posiblemente en varias formas de pago) entre una lista
   * de saldos pendientes ordenados del más antiguo al más nuevo (FIFO) — el
   * mecanismo detrás de "pagar un monto libre a un proveedor/pagador" que
   * amortiza sus compras más viejas primero, en vez de tener que pagar orden
   * por orden. Devuelve, por cada combinación (orden, forma de pago) que
   * recibió algo, cuánto le tocó — así se puede generar el registro por
   * orden (SupplierPayment/PayerRepayment) sin perder de qué método vino
   * cada parte.
   */
  private allocatePaymentAcrossOrders(
    orders: Array<{ id: string; outstanding: number }>,
    legs: PurchasePaymentLeg[],
  ): Array<{ orderId: string; legIndex: number; amount: number }> {
    const allocations: Array<{ orderId: string; legIndex: number; amount: number }> = [];
    let legIndex = 0;
    let legRemaining = legs[0]?.amount ?? 0;

    for (const order of orders) {
      let need = order.outstanding;
      while (need > 0.009 && legIndex < legs.length) {
        const take = Math.min(need, legRemaining);
        if (take > 0.009) {
          allocations.push({ orderId: order.id, legIndex, amount: take });
          need -= take;
          legRemaining -= take;
        }
        if (legRemaining <= 0.009) {
          legIndex++;
          legRemaining = legs[legIndex]?.amount ?? 0;
        }
      }
      if (legIndex >= legs.length && need > 0.009) break;
    }
    return allocations;
  }

  /**
   * Pago "por monto" a un proveedor: en vez de elegir una OC puntual, se
   * indica cuánto se le quiere pagar en total y el sistema lo reparte solo
   * entre sus compras pendientes más antiguas (FIFO) hasta agotar el monto
   * — así se puede simplemente "abonar S/500 a Distribuidora X" sin ir
   * orden por orden. El dinero sale una sola vez por cada forma de pago (no
   * se fragmenta el movimiento de caja por orden), pero cada OC tocada
   * queda con su propio SupplierPayment para trazabilidad exacta.
   */
  async payToSupplier(supplierId: string, userId: string, legs: PurchasePaymentLeg[], reference?: string, notes?: string) {
    const amount = legs.reduce((sum, l) => sum + l.amount, 0);
    if (amount <= 0) throw new BusinessError('El monto debe ser mayor a 0.');
    if (legs.some((l) => l.amount <= 0)) {
      throw new BusinessError('Cada forma de pago debe tener un monto mayor a 0.');
    }

    const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, deletedAt: null } });
    if (!supplier) throw new NotFoundError('Proveedor');

    const openOrders = await prisma.purchaseOrder.findMany({
      // hasDiscrepancy: false — las OC observadas quedan fuera del reparto
      // automático hasta resolverse (se pueden seguir pagando manual/
      // individualmente con payOrder si hace falta salir del paso).
      where: { supplierId, status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] }, paymentStatus: { not: 'PAID' }, hasDiscrepancy: false },
      orderBy: { createdAt: 'asc' },
      select: { id: true, totalAmount: true, paidAmount: true },
    });
    const orders = openOrders.map((o) => ({ id: o.id, outstanding: Number(o.totalAmount) - Number(o.paidAmount) }));
    const totalOutstanding = orders.reduce((s, o) => s + o.outstanding, 0);
    if (totalOutstanding <= 0.009) throw new BusinessError('Este proveedor no tiene deuda pendiente.');
    if (amount > totalOutstanding + 0.009) {
      throw new BusinessError(`El monto excede la deuda total con este proveedor (S/ ${totalOutstanding.toFixed(2)}).`);
    }

    const allocations = this.allocatePaymentAcrossOrders(orders, legs);

    await prisma.$transaction(async (tx) => {
      const batch = await tx.supplierPaymentBatch.create({
        data: { supplierId, userId, totalAmount: amount, reference, notes },
      });

      const byOrder = new Map<string, number>();
      const rowsByLeg = new Map<number, string[]>();
      for (const a of allocations) {
        const row = await tx.supplierPayment.create({
          data: {
            purchaseOrderId: a.orderId, userId, amount: a.amount,
            method: legs[a.legIndex].method as never, reference, notes, batchId: batch.id,
          },
        });
        rowsByLeg.set(a.legIndex, [...(rowsByLeg.get(a.legIndex) ?? []), row.id]);
        byOrder.set(a.orderId, (byOrder.get(a.orderId) ?? 0) + a.amount);
      }

      for (const [orderId, allocated] of byOrder) {
        const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        const newPaidAmount = Number(order.paidAmount) + allocated;
        const newStatus = newPaidAmount >= Number(order.totalAmount) - 0.009 ? 'PAID' : 'PARTIAL';
        await tx.purchaseOrder.update({ where: { id: orderId }, data: { paidAmount: newPaidAmount, paymentStatus: newStatus } });
      }

      // El dinero sale UNA vez por cada forma de pago, por el monto real
      // usado de esa forma — no se fragmenta el movimiento de caja por orden.
      const usedPerLeg = new Map<number, number>();
      for (const a of allocations) usedPerLeg.set(a.legIndex, (usedPerLeg.get(a.legIndex) ?? 0) + a.amount);

      const description = `Pago a proveedor (por monto): ${supplier.businessName} — ${byOrder.size} orden(es)`;
      for (const [legIndex, legAmount] of usedPerLeg) {
        const leg = legs[legIndex];
        let cashSession = null;
        if (leg.method === 'CASH' && leg.cashSessionId) {
          cashSession = await tx.cashSession.findFirst({ where: { id: leg.cashSessionId, status: 'OPEN' } });
        }
        if (cashSession) {
          await tx.cashMovement.create({
            data: {
              cashSessionId: cashSession.id, type: 'WITHDRAWAL', amount: legAmount, reason: description,
              referenceType: 'PURCHASE_PAYMENT_BATCH', referenceId: batch.id,
            },
          });
          await tx.supplierPayment.updateMany({ where: { id: { in: rowsByLeg.get(legIndex) ?? [] } }, data: { cashSessionId: cashSession.id } });
        } else {
          await treasuryService.recordMovementInTx(
            tx, 'WITHDRAWAL', legAmount, description, userId, 'PURCHASE_PAYMENT_BATCH', batch.id, methodToAccount(leg.method),
          );
        }
      }

      return batch;
    });

    emitEvent('erp:cash-updated');
    return this.getSupplierStatement(supplierId);
  }

  // Total real que se debe a CADA proveedor (no solo lo que aparece en la
  // página actual de /payable) — la base de la "Cuentas por Pagar" agrupada.
  async getPayableSummary() {
    const openOrders = await prisma.purchaseOrder.findMany({
      where: { status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] }, paymentStatus: { not: 'PAID' } },
      select: {
        supplierId: true, totalAmount: true, paidAmount: true, createdAt: true, dueDate: true, hasDiscrepancy: true,
        supplier: { select: { businessName: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const bySupplier = new Map<string, {
      supplierId: string; businessName: string; totalOwed: number; orderCount: number; oldestDate: Date;
      overdueCount: number; observedCount: number; aging: Record<AgingBucket, number>;
    }>();
    for (const o of openOrders) {
      const outstanding = Number(o.totalAmount) - Number(o.paidAmount);
      const isOverdue = !!o.dueDate && o.dueDate.getTime() < Date.now();
      const entry = bySupplier.get(o.supplierId);
      const bucket = getAgingBucket(o.createdAt);
      if (entry) {
        entry.totalOwed += outstanding;
        entry.orderCount += 1;
        entry.aging[bucket] += outstanding;
        if (isOverdue) entry.overdueCount += 1;
        if (o.hasDiscrepancy) entry.observedCount += 1;
      } else {
        const aging = emptyAgingSummary();
        aging[bucket] = outstanding;
        bySupplier.set(o.supplierId, {
          supplierId: o.supplierId, businessName: o.supplier.businessName,
          totalOwed: outstanding, orderCount: 1, oldestDate: o.createdAt,
          overdueCount: isOverdue ? 1 : 0, observedCount: o.hasDiscrepancy ? 1 : 0, aging,
        });
      }
    }

    const suppliers = [...bySupplier.values()].sort((a, b) => b.totalOwed - a.totalOwed);
    return { suppliers, grandTotal: suppliers.reduce((s, x) => s + x.totalOwed, 0) };
  }

  // "Estado de cuenta" real de un proveedor: qué se le debe, por qué compras
  // (fechas y montos) y el historial reciente de pagos ya hechos — a
  // diferencia de getSupplierSettlement (que solo muestra pagos pasados),
  // esto responde "cuánto le debo y por qué" de una sola vez.
  async getSupplierStatement(supplierId: string) {
    const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw new NotFoundError('Proveedor');

    const [openOrders, recentPayments] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where: { supplierId, status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] }, paymentStatus: { not: 'PAID' } },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, orderNumber: true, createdAt: true, receivedDate: true, totalAmount: true, paidAmount: true,
          supplierInvoice: true, dueDate: true, hasDiscrepancy: true, status: true, voidedAt: true,
        },
      }),
      prisma.supplierPayment.findMany({
        where: { purchaseOrder: { supplierId } },
        orderBy: { paidAt: 'desc' },
        take: 30,
        include: {
          purchaseOrder: { select: { orderNumber: true } },
          user: { select: { firstName: true, lastName: true } },
          reversedBy: { select: { firstName: true, lastName: true } },
          cashSession: { select: { cashRegister: { select: { name: true } } } },
        },
      }),
    ]);

    const aging = emptyAgingSummary();
    const debts = openOrders.map((o) => {
      const outstanding = Number(o.totalAmount) - Number(o.paidAmount);
      const bucket = getAgingBucket(o.createdAt);
      aging[bucket] += outstanding;
      return {
        orderId: o.id,
        orderNumber: o.orderNumber,
        date: o.receivedDate ?? o.createdAt,
        dueDate: o.dueDate,
        supplierInvoice: o.supplierInvoice,
        totalAmount: Number(o.totalAmount),
        paidAmount: Number(o.paidAmount),
        outstanding,
        agingBucket: bucket,
        accountingState: getAccountingState(o),
      };
    });

    return {
      supplier: { id: supplier.id, businessName: supplier.businessName, taxId: supplier.taxId },
      totalOwed: debts.reduce((s, d) => s + d.outstanding, 0),
      aging,
      debts,
      recentPayments: recentPayments.map((p) => ({
        id: p.id, paidAt: p.paidAt, amount: Number(p.amount), method: p.method,
        reference: p.reference, notes: p.notes, batchId: p.batchId,
        cashRegisterName: p.cashSession?.cashRegister.name ?? null,
        orderNumber: p.purchaseOrder.orderNumber,
        user: `${p.user.firstName} ${p.user.lastName}`,
        reversedAt: p.reversedAt, reversalReason: p.reversalReason,
        reversedBy: p.reversedBy ? `${p.reversedBy.firstName} ${p.reversedBy.lastName}` : null,
      })),
    };
  }

  // El producto comodín ("Otros/Venta varios") no tiene costo real — cada
  // venta suya es algo distinto con un monto libre que el cajero escribe a
  // mano. Registrar una compra contra él le infla el costo promedio
  // ponderado (weighted-average) a un número que después se copia a
  // CUALQUIER venta de "Otros/Varios", sin relación con lo que en verdad se
  // vendió. Ya pasó: varias compras aquí llevaron su costo a S/8.19 y eso
  // hizo que el margen del día se viera en casi 0% aunque las ventas reales
  // tenían margen normal (ver sales.service.ts, que además ya no copia el
  // costo de este producto a las ventas por la misma razón).
  private async assertNoMiscItem(productIds: string[]) {
    const miscProduct = await prisma.product.findFirst({ where: { isMiscItem: true }, select: { id: true } });
    if (miscProduct && productIds.includes(miscProduct.id)) {
      throw new BusinessError('"Otros/Venta varios" es sólo para vender algo fuera de catálogo — no registres compras contra él. Crea el producto real primero.');
    }
  }

  private async trackSupplierProduct(supplierId: string, productId: string, price: number, confirmed = false) {
    await prisma.supplierProduct.upsert({
      where: { supplierId_productId: { supplierId, productId } },
      create: { supplierId, productId, price, lastPurchaseAt: confirmed ? new Date() : undefined },
      update: { price, ...(confirmed ? { lastPurchaseAt: new Date() } : {}) },
    });
  }

  /**
   * Corrige cantidad y/o costo cotizado de una línea ANTES de recibir la
   * mercadería — para errores de tipeo (ej. "1" en vez de "20") sin tener que
   * anular y rehacer toda la orden. Una vez que la orden tiene algo recibido,
   * la línea ya no se puede tocar aquí (usa "corregir línea recibida", que sí
   * revierte costo/stock con exactitud).
   */
  async updateOrderItem(orderId: string, itemId: string, data: { orderedQty?: number; unitCost?: number }) {
    const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError('Orden de compra');
    if (order.voidedAt) throw new BusinessError('Esta compra ya fue anulada.');
    if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT'].includes(order.status)) {
      throw new BusinessError('Solo se puede editar la cantidad o costo de una orden que todavía no tiene mercadería recibida.');
    }

    const item = await prisma.purchaseOrderItem.findFirst({ where: { id: itemId, purchaseOrderId: orderId } });
    if (!item) throw new NotFoundError('Línea de la orden');

    const newQty = data.orderedQty ?? Number(item.orderedQty);
    const newUnitCost = data.unitCost ?? Number(item.unitCost);
    if (newQty <= 0) throw new BusinessError('La cantidad debe ser mayor a 0.');
    if (newUnitCost < 0) throw new BusinessError('El costo unitario no puede ser negativo.');

    await prisma.$transaction(async (tx) => {
      await tx.purchaseOrderItem.update({
        where: { id: itemId },
        data: { orderedQty: newQty, unitCost: newUnitCost, subtotal: newQty * newUnitCost },
      });
      await this.recalcOrderTotals(tx, orderId);
    });

    return this.getOrder(orderId);
  }

  async approveOrder(id: string, approverId: string) {
    const order = await prisma.purchaseOrder.findFirst({ where: { id, status: 'PENDING_APPROVAL' } });
    if (!order) throw new BusinessError('Solo se pueden aprobar órdenes en estado PENDING_APPROVAL.');
    return prisma.purchaseOrder.update({
      where: { id },
      data: { status: 'APPROVED', approvedById: approverId },
    });
  }

  async cancelOrder(id: string) {
    const order = await prisma.purchaseOrder.findUnique({ where: { id } });
    if (!order) throw new NotFoundError('Orden de compra');
    if (['RECEIVED', 'PARTIALLY_RECEIVED', 'CANCELLED'].includes(order.status)) {
      throw new BusinessError('Esta orden ya tiene mercadería recibida — usa "Anular compra" para revertir el stock y costo correctamente.');
    }
    return prisma.purchaseOrder.update({ where: { id }, data: { status: 'CANCELLED' } });
  }

  /**
   * Cuánto encarece el IGV el costo de las líneas de una compra (1 = nada).
   * Ver purchaseTaxFactor: solo aplica si el IGV es costo para el negocio.
   */
  async orderTaxFactor(order: { subtotal: Prisma.Decimal | number; taxAmount: Prisma.Decimal | number; igvIncluded?: boolean }): Promise<number> {
    if (!(Number(order.taxAmount) > 0)) return 1;
    const values = await getSettingValues(['purchase_igv_is_cost']);
    return purchaseTaxFactor(Number(order.subtotal), Number(order.taxAmount), values.purchase_igv_is_cost !== 'false', !!order.igvIncluded);
  }

  /**
   * Núcleo del Costo Promedio Ponderado: recalcula stock y costo de un
   * producto por UNA línea de compra (o bonificación), y deja el rastro en
   * el kardex (InventoryMovement) con el costo de antes/después para poder
   * revertirlo con exactitud si la compra se anula más adelante.
   *
   * El costo de una bonificación se fuerza a 0 aquí, sin importar lo que
   * llegue en unitCost — así ninguna llamada externa puede saltarse la regla.
   * La cantidad bonificada sí suma al stock, así que el promedio baja, pero
   * el costo total pagado no cambia.
   */
  private async applyPurchaseLine(
    tx: Prisma.TransactionClient,
    input: {
      productId: string; quantity: number; unitCost: number; isBonus: boolean; taxFactor?: number;
      supplierSku?: string; unitsPerPack?: number; listUnitCost?: number;
    },
    context: { userId: string; supplierId: string; referenceId: string; notes: string },
  ) {
    // Bloquea la fila del producto hasta terminar: el costo promedio se calcula
    // con el stock leído, y una venta simultánea no debe cambiarlo en medio.
    await tx.$queryRaw`SELECT id FROM products WHERE id = ${input.productId} FOR UPDATE`;
    const product = await tx.product.findUnique({ where: { id: input.productId } });
    if (!product) throw new NotFoundError(`Producto ${input.productId}`);

    // El costo que entra al inventario incluye el IGV de la compra cuando el
    // negocio no lo recupera (NRUS): taxFactor = 1.18 en una compra "+IGV".
    // El precio de lista del proveedor (supplierProduct) se guarda sin IGV.
    const effectiveCost = input.isBonus ? 0 : round4(input.unitCost * (input.taxFactor ?? 1));
    const stockBefore = Number(product.currentStock);
    const avgCostBefore = Number(product.costPrice);
    const stockAfter = stockBefore + input.quantity;
    const avgCostAfter = weightedAverageCost(stockBefore, avgCostBefore, input.quantity, effectiveCost);

    await tx.product.update({
      where: { id: input.productId },
      data: {
        currentStock: stockAfter,
        costPrice: avgCostAfter,
        // El costo real de ESTA compra (no el promedio) — es el que alimenta
        // la alerta de margen bajo en productos de precio volátil. Las
        // bonificaciones (costo 0) no cuentan como "último precio pagado".
        ...(!input.isBonus && input.unitCost > 0 ? { lastPurchaseCost: effectiveCost, lastPurchaseAt: new Date() } : {}),
      },
    });

    await tx.inventoryMovement.create({
      data: {
        productId: input.productId,
        type: 'PURCHASE_IN',
        quantity: input.quantity,
        quantityBefore: stockBefore,
        quantityAfter: stockAfter,
        unitCost: effectiveCost,
        avgCostBefore,
        avgCostAfter,
        referenceType: 'PURCHASE',
        referenceId: context.referenceId,
        userId: context.userId,
        notes: context.notes,
      },
    });

    // El catálogo de precios del proveedor no debe ensuciarse con
    // bonificaciones (costo forzado a 0) — solo se registra con líneas pagadas.
    if (!input.isBonus) {
      // Código del proveedor y unidades por caja solo si vinieron en esta
      // compra: así una compra por unidad no borra lo ya aprendido.
      const price = input.listUnitCost ?? input.unitCost;
      const learned = {
        ...(input.supplierSku ? { supplierSku: input.supplierSku } : {}),
        ...(input.unitsPerPack ? { unitsPerPack: input.unitsPerPack } : {}),
      };
      await tx.supplierProduct.upsert({
        where: { supplierId_productId: { supplierId: context.supplierId, productId: input.productId } },
        create: { supplierId: context.supplierId, productId: input.productId, price, lastPurchaseAt: new Date(), ...learned },
        update: { price, lastPurchaseAt: new Date(), ...learned },
      });
    }
  }

  /**
   * Encuentra o crea la línea de la orden para un producto recibido — una
   * bonificación puede ser de un producto que nunca estuvo en la orden
   * original (ej. compras atún y te regalan mermelada), así que no siempre
   * hay una línea previa que incrementar.
   *
   * Si la línea ya existía (venía de la orden original), también hay que
   * actualizar su costo/bonificación/subtotal a lo que realmente se recibió
   * — antes solo se incrementaba receivedQty, así que si el almacenero
   * marcaba "es bonificación" al recibir, esa corrección se perdía y la
   * orden seguía cobrando el costo original cotizado (lo que le debía
   * quedar al proveedor terminaba mal calculado).
   */
  private async upsertOrderItemReceipt(
    tx: Prisma.TransactionClient,
    orderId: string,
    existingItems: Array<{ id: string; productId: string; receivedQty: Prisma.Decimal | number }>,
    item: { productId: string; receivedQty: number; unitCost: number; isBonus: boolean },
  ) {
    const existing = existingItems.find(oi => oi.productId === item.productId);
    if (existing) {
      const newReceivedQty = Number(existing.receivedQty) + item.receivedQty;
      await tx.purchaseOrderItem.update({
        where: { id: existing.id },
        data: {
          receivedQty: newReceivedQty,
          unitCost: item.isBonus ? 0 : item.unitCost,
          isBonus: item.isBonus,
          subtotal: item.isBonus ? 0 : newReceivedQty * item.unitCost,
        },
      });
    } else {
      await tx.purchaseOrderItem.create({
        data: {
          purchaseOrderId: orderId,
          productId: item.productId,
          orderedQty: item.receivedQty,
          receivedQty: item.receivedQty,
          unitCost: item.isBonus ? 0 : item.unitCost,
          isBonus: item.isBonus,
          subtotal: item.isBonus ? 0 : item.receivedQty * item.unitCost,
        },
      });
    }
  }

  /**
   * Recalcula subtotal/IGV/total de la orden a partir de sus líneas — se usa
   * después de recibir mercadería o de corregir una línea, para que "cuánto
   * se le debe al proveedor" siempre refleje lo realmente recibido (costo y
   * bonificación reales), no solo lo cotizado en la orden original.
   */
  private async recalcOrderTotals(tx: Prisma.TransactionClient, orderId: string) {
    const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
    const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: orderId } });

    const linesTotal = items.reduce((s, i) => s + Number(i.subtotal), 0);
    const oldSubtotal = Number(order.subtotal);
    const { subtotal: newSubtotal, taxAmount: newTaxAmount, totalAmount: newTotalAmount } = purchaseTotals(linesTotal, {
      igvIncluded: order.igvIncluded,
      legacyTaxRatio: oldSubtotal > 0 ? Number(order.taxAmount) / oldSubtotal : 0,
      perception: Number(order.perceptionAmount),
    });

    const paidAmount = Number(order.paidAmount);
    const newPaymentStatus = paidAmount <= 0 ? 'CREDIT' : paidAmount >= newTotalAmount - 0.009 ? 'PAID' : 'PARTIAL';

    await tx.purchaseOrder.update({
      where: { id: orderId },
      data: { subtotal: newSubtotal, taxAmount: newTaxAmount, totalAmount: newTotalAmount, paymentStatus: newPaymentStatus },
    });
  }

  async receiveOrder(
    orderId: string,
    userId: string,
    items: Array<{ productId: string; receivedQty: number; unitCost: number; isBonus?: boolean; batchNumber?: string; expiryDate?: Date }>,
    notes?: string,
    payment?: PurchasePaymentInput,
    // Igual que en Registrar Compra: si un tercero financia toda o parte de
    // esta recepción, esa porción no sale de Caja General — se abre/suma
    // como deuda de la empresa hacia él. El resto (si queda) se paga al
    // contado vía `payment` o queda a crédito con el proveedor.
    payerId?: string,
    payerAmount?: number,
  ) {
    const order = await this.getOrder(orderId);
    if (!['PENDING_APPROVAL', 'APPROVED', 'SENT', 'PARTIALLY_RECEIVED'].includes(order.status)) {
      throw new BusinessError('Solo se puede recibir mercadería en órdenes aprobadas o enviadas.');
    }

    // Lácteos, panadería, carnes y embutidos: sin fecha de vencimiento no se
    // recibe (las pérdidas por vencimiento nacen de no saber cuándo vence).
    await inventoryAlertsService.assertExpiryDates(
      items.map((i) => ({ productId: i.productId, qty: i.receivedQty, expiryDate: i.expiryDate })),
    );

    const payer = payerId ? await prisma.payer.findFirst({ where: { id: payerId, deletedAt: null } }) : null;
    if (payerId && !payer) throw new NotFoundError('Pagador');
    if (payer && order.payerId && order.payerId !== payer.id) {
      throw new BusinessError('Esta compra ya está financiada por otro pagador — no se puede asignar uno distinto.');
    }

    // Lo que realmente se le debe al proveedor por ESTA recepción (una orden
    // puede recibirse en varias partes, cada una con su propio pago o no).
    const receiptTotal = items.reduce((sum, i) => sum + (i.isBonus ? 0 : i.receivedQty * i.unitCost), 0);
    const payerAmt = payer ? Math.max(0, Math.min(payerAmount ?? receiptTotal, receiptTotal)) : 0;
    if (payer && payerAmt <= 0.009) {
      throw new BusinessError('El monto financiado por el pagador debe ser mayor a 0.');
    }
    // Lo que falta cubrir con las formas de pago normales, después de
    // restar lo que puso el pagador — es contra esto que se valida `payment`.
    const paymentTarget = receiptTotal - payerAmt;

    // OBSERVADO: si el costo con el que se recibe no coincide con lo
    // cotizado originalmente en la orden, se marca para que quede fuera de
    // los pagos "por monto" (FIFO) hasta que alguien lo revise — no bloquea
    // la recepción en sí.
    const discrepancyNotes: string[] = [];
    for (const item of items) {
      if (item.isBonus || item.receivedQty <= 0) continue;
      const original = order.items.find(oi => oi.productId === item.productId);
      if (original && Math.abs(Number(original.unitCost) - item.unitCost) > 0.01) {
        discrepancyNotes.push(
          `${original.product.name}: cotizado S/ ${Number(original.unitCost).toFixed(2)} vs. recibido S/ ${item.unitCost.toFixed(2)}`,
        );
      }
    }
    const discrepancyDetected = discrepancyNotes.length > 0;

    const receipt = await prisma.$transaction(async (tx) => {
      const receipt = await tx.purchaseReceipt.create({
        data: {
          purchaseOrderId: orderId,
          notes,
          items: {
            create: items.map(i => ({
              productId: i.productId,
              orderedQty: order.items.find(oi => oi.productId === i.productId)?.orderedQty ?? 0,
              receivedQty: i.receivedQty,
              unitCost: i.isBonus ? 0 : i.unitCost,
              isBonus: i.isBonus ?? false,
              batchNumber: i.batchNumber,
              expiryDate: i.expiryDate,
            })),
          },
        },
      });

      for (const item of items) {
        if (item.receivedQty <= 0) continue;

        await this.applyPurchaseLine(tx, {
          productId: item.productId,
          quantity: item.receivedQty,
          unitCost: item.unitCost,
          isBonus: item.isBonus ?? false,
          taxFactor: await this.orderTaxFactor(order),
        }, {
          userId,
          supplierId: order.supplierId,
          referenceId: orderId,
          notes: `Recepción OC ${order.orderNumber}${item.isBonus ? ' (bonificación)' : ''}`,
        });

        await this.upsertOrderItemReceipt(tx, orderId, order.items, {
          productId: item.productId,
          receivedQty: item.receivedQty,
          unitCost: item.unitCost,
          isBonus: item.isBonus ?? false,
        });

        // Fecha de vencimiento ingresada al recibir — se guarda como lote
        // para poder alertar antes de que se venza (ver Inventario > Alertas).
        if (item.expiryDate) {
          await inventoryAlertsService.createBatch(tx, {
            productId: item.productId,
            batchNumber: item.batchNumber,
            quantity: item.receivedQty,
            expiryDate: item.expiryDate,
            purchaseOrderId: orderId,
            supplierId: order.supplierId,
            unitCost: item.isBonus ? 0 : round4(item.unitCost * (await this.orderTaxFactor(order))),
            userId,
          });
        }
      }

      // El total de la orden se recalcula desde las líneas ya actualizadas —
      // así, si al recibir se marcó algo como bonificación o con otro costo,
      // "cuánto se le debe al proveedor" queda reflejando la realidad y no
      // lo originalmente cotizado.
      await this.recalcOrderTotals(tx, orderId);

      const updatedItems = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: orderId } });
      const allReceived = updatedItems.every(i => Number(i.receivedQty) >= Number(i.orderedQty));
      const anyReceived = updatedItems.some(i => Number(i.receivedQty) > 0);
      const newStatus = allReceived ? 'RECEIVED' : anyReceived ? 'PARTIALLY_RECEIVED' : order.status;

      let dueDate: Date | undefined;
      if (allReceived && !order.dueDate) {
        dueDate = new Date();
        dueDate.setDate(dueDate.getDate() + (order.supplier.paymentTermDays ?? 30));
      }

      let payerUpdate: Prisma.PurchaseOrderUncheckedUpdateInput = {};
      if (payer && payerAmt > 0) {
        const beforePayer = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        const newPaidAmount = Number(beforePayer.paidAmount) + payerAmt;
        const newPaymentStatus = newPaidAmount >= Number(beforePayer.totalAmount) - 0.009 ? 'PAID' as const
          : newPaidAmount > 0 ? 'PARTIAL' as const : 'CREDIT' as const;
        payerUpdate = {
          payerId: payer.id,
          payerAmount: Number(beforePayer.payerAmount) + payerAmt,
          paidAmount: newPaidAmount,
          paymentStatus: newPaymentStatus,
        };
      }

      await tx.purchaseOrder.update({
        where: { id: orderId },
        data: {
          status: newStatus,
          receivedDate: allReceived ? new Date() : undefined,
          dueDate,
          ...(discrepancyDetected ? {
            hasDiscrepancy: true,
            discrepancyNotes: [order.discrepancyNotes, ...discrepancyNotes].filter(Boolean).join(' | '),
          } : {}),
          ...payerUpdate,
        },
      });

      if (payer && payerAmt > 0) {
        await payerLedgerService.recordMovementInTx(
          tx, payer.id, 'CARGO', payerAmt,
          `Compra financiada: OC ${order.orderNumber} — ${order.supplier.businessName}`,
          userId, 'PURCHASE', orderId,
        );
      }

      if (payment?.paid && paymentTarget > 0) {
        const legs = payment.legs ?? [];
        const legsSum = legs.reduce((sum, l) => sum + l.amount, 0);
        if (Math.abs(legsSum - paymentTarget) > 0.01) {
          throw new BusinessError(
            `La suma de las formas de pago (S/ ${legsSum.toFixed(2)}) no coincide con el total a pagar (S/ ${paymentTarget.toFixed(2)}).`,
          );
        }
        const freshOrder = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        await this.applyPurchasePaymentLegs(
          tx, orderId, Number(freshOrder.totalAmount), legs, userId,
          `Pago de compra: OC ${order.orderNumber} — ${order.supplier.businessName}`,
        );
      }

      return receipt;
    });

    if (payment?.paid) emitEvent('erp:cash-updated');
    return receipt;
  }

  /**
   * Marca/desmarca a mano una compra como OBSERVADA (discrepancia entre lo
   * pedido y lo recibido, o cualquier otro reclamo pendiente con el
   * proveedor) — mientras esté marcada, queda fuera de los pagos "por
   * monto" (FIFO), pero se puede seguir pagando manual/individualmente y no
   * bloquea nada más.
   */
  async setDiscrepancy(orderId: string, hasDiscrepancy: boolean, notes?: string) {
    const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError('Orden de compra');
    if (order.voidedAt) throw new BusinessError('Esta compra ya fue anulada.');

    await prisma.purchaseOrder.update({
      where: { id: orderId },
      data: {
        hasDiscrepancy,
        discrepancyNotes: hasDiscrepancy ? (notes ?? order.discrepancyNotes) : null,
      },
    });
    return this.getOrder(orderId);
  }

  /**
   * "Registrar Compra" — cuando la mercadería ya llegó con factura/guía en
   * mano, no hace falta el ciclo orden→aprobación→recepción: se registra y
   * se aplica todo de inmediato (stock, CPP, kardex) en una sola transacción.
   */
  async createDirectPurchase(userId: string, data: {
    supplierId: string;
    documentNumber?: string;
    doc?: SupplierDocInput;
    date?: Date;
    notes?: string;
    includeTax?: boolean;
    perceptionAmount?: number;
    items: DirectPurchaseItemInput[];
    payment?: PurchasePaymentInput;
    // Si un pagador (tercero, ej. "mi papá") financió toda o parte de esta
    // compra, esa porción no sale de Caja General — se abre como deuda de la
    // empresa hacia él. El resto (si queda) se paga al contado vía `payment`
    // (legs) o queda a crédito con el proveedor, como cualquier otra compra.
    payerId?: string;
    payerAmount?: number;
  }) {
    const supplier = await prisma.supplier.findFirst({ where: { id: data.supplierId, deletedAt: null } });
    if (!supplier) throw new NotFoundError('Proveedor');
    if (data.items.length === 0) throw new BusinessError('La compra debe tener al menos un producto.');
    await this.assertNoMiscItem(data.items.map(i => i.productId));
    await inventoryAlertsService.assertExpiryDates(
      data.items.map((i) => ({ productId: i.productId, qty: i.quantity, expiryDate: i.expiryDate })),
    );

    const payer = data.payerId
      ? await prisma.payer.findFirst({ where: { id: data.payerId, deletedAt: null } })
      : null;
    if (data.payerId && !payer) throw new NotFoundError('Pagador');

    let linesTotal = 0;
    for (const item of data.items) {
      if (!item.isBonus) linesTotal += item.quantity * item.unitCost;
    }
    // Igual que en las órdenes de compra: "afecto a IGV" = los costos ya
    // traen el IGV (solo se calcula lo que va dentro). La percepción va
    // aparte: se le paga al proveedor pero no es costo de la mercadería.
    const igvIncluded = !!data.includeTax;
    const { subtotal, taxAmount, totalAmount } = purchaseTotals(linesTotal, { igvIncluded, perception: data.perceptionAmount });
    const now = data.date ?? new Date();

    // Sin payerAmount explícito pero con payerId, se asume que financió el
    // 100% (comportamiento de antes, cuando era todo-o-nada).
    const payerAmount = payer ? Math.min(data.payerAmount ?? totalAmount, totalAmount) : 0;
    if (payer && payerAmount <= 0.009) {
      throw new BusinessError('El monto financiado por el pagador debe ser mayor a 0.');
    }
    const legs = data.payment?.paid ? (data.payment.legs ?? []) : [];
    const legsSum = legs.reduce((sum, l) => sum + l.amount, 0);
    if (legsSum + payerAmount > totalAmount + 0.01) {
      throw new BusinessError(
        `La suma de lo pagado al contado (S/ ${legsSum.toFixed(2)}) y lo financiado por el pagador `
        + `(S/ ${payerAmount.toFixed(2)}) supera el total de la compra (S/ ${totalAmount.toFixed(2)}).`,
      );
    }

    const remainingToSupplier = totalAmount - payerAmount - legsSum;
    const dueDate = remainingToSupplier > 0.009 ? (() => {
      const d = new Date(now);
      d.setDate(d.getDate() + (supplier.paymentTermDays ?? 30));
      return d;
    })() : null;

    const { orderId } = await prisma.$transaction(async (tx) => {
      const docFields = await this.resolveSupplierDoc(
        tx, data.supplierId,
        data.doc ?? (data.documentNumber ? { text: data.documentNumber } : undefined),
      );
      const order = await tx.purchaseOrder.create({
        data: {
          orderNumber: await this.nextOrderNumber(),
          supplierId: data.supplierId,
          userId,
          status: 'RECEIVED',
          receivedDate: now,
          ...docFields,
          notes: data.notes,
          subtotal,
          taxAmount,
          totalAmount,
          igvIncluded,
          perceptionAmount: round2(data.perceptionAmount ?? 0),
          dueDate,
          // Lo que el pagador puso ya queda saldado con el proveedor de
          // inmediato (paidAmount arranca en payerAmount); lo que falta se
          // completa abajo con los legs de pago al contado, si los hay.
          ...(payer ? {
            payerId: payer.id,
            payerAmount,
            paidAmount: payerAmount,
            paymentStatus: payerAmount >= totalAmount - 0.009 ? 'PAID' as const : payerAmount > 0 ? 'PARTIAL' as const : 'CREDIT' as const,
          } : {}),
          items: {
            create: data.items.map(i => ({
              productId: i.productId,
              orderedQty: i.quantity,
              receivedQty: i.quantity,
              unitCost: i.isBonus ? 0 : i.unitCost,
              isBonus: i.isBonus ?? false,
              subtotal: i.isBonus ? 0 : i.quantity * i.unitCost,
            })),
          },
        },
      });

      await tx.purchaseReceipt.create({
        data: {
          purchaseOrderId: order.id,
          notes: 'Registrado directamente (compra ya recibida).',
          items: {
            create: data.items.map(i => ({
              productId: i.productId,
              orderedQty: i.quantity,
              receivedQty: i.quantity,
              unitCost: i.isBonus ? 0 : i.unitCost,
              isBonus: i.isBonus ?? false,
              batchNumber: i.batchNumber,
              expiryDate: i.expiryDate,
            })),
          },
        },
      });

      for (const item of data.items) {
        await this.applyPurchaseLine(tx, {
          productId: item.productId,
          quantity: item.quantity,
          unitCost: item.unitCost,
          isBonus: item.isBonus ?? false,
          taxFactor: await this.orderTaxFactor({ subtotal, taxAmount, igvIncluded }),
          supplierSku: item.supplierSku,
          unitsPerPack: item.unitsPerPack,
          listUnitCost: item.listUnitCost,
        }, {
          userId,
          supplierId: data.supplierId,
          referenceId: order.id,
          notes: `Compra ${order.orderNumber}${item.isBonus ? ' (bonificación)' : ''}`,
        });

        if (item.expiryDate) {
          await inventoryAlertsService.createBatch(tx, {
            productId: item.productId,
            batchNumber: item.batchNumber,
            quantity: item.quantity,
            expiryDate: item.expiryDate,
            purchaseOrderId: order.id,
            supplierId: data.supplierId,
            unitCost: item.isBonus ? 0 : round4(item.unitCost * (await this.orderTaxFactor({ subtotal, taxAmount, igvIncluded }))),
            userId,
          });
        }
      }

      if (payer && payerAmount > 0) {
        await payerLedgerService.recordMovementInTx(
          tx, payer.id, 'CARGO', payerAmount,
          `Compra financiada: OC ${order.orderNumber} — ${supplier.businessName}`,
          userId, 'PURCHASE', order.id,
        );
      }

      if (legsSum > 0) {
        await this.applyPurchasePaymentLegs(
          tx, order.id, totalAmount, legs, userId,
          `Pago de compra: OC ${order.orderNumber} — ${supplier.businessName}`,
        );
      }

      return { orderId: order.id };
    });

    if (legsSum > 0) emitEvent('erp:cash-updated');
    return this.getOrder(orderId);
  }

  /**
   * Antes de anular, avisa si ya se vendieron esos productos después de la
   * compra — revertir el costo en ese caso podría no reflejar la realidad
   * actual del inventario (regla de negocio pedida explícitamente).
   */
  async checkVoidWarnings(orderId: string) {
    const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order) throw new NotFoundError('Orden de compra');

    const productIds = [...new Set(order.items.map(i => i.productId))];
    const cutoff = order.receivedDate ?? order.createdAt;

    const salesAfter = await prisma.saleItem.findMany({
      where: {
        productId: { in: productIds },
        sale: { createdAt: { gt: cutoff }, status: 'COMPLETED' },
      },
      distinct: ['productId'],
      include: { product: { select: { name: true } } },
    });

    return {
      hasWarning: salesAfter.length > 0,
      affectedProducts: salesAfter.map(s => s.product.name),
    };
  }

  async voidPurchase(orderId: string, userId: string, reason: string) {
    const order = await prisma.purchaseOrder.findUnique({
      where: { id: orderId },
      include: { supplier: { select: { businessName: true } } },
    });
    if (!order) throw new NotFoundError('Orden de compra');
    if (order.status !== 'RECEIVED') throw new BusinessError('Solo se pueden anular compras que ya fueron recibidas por completo.');
    if (order.voidedAt) throw new BusinessError('Esta compra ya fue anulada.');
    if (Number(order.payerReimbursedAmount) > 0) {
      throw new BusinessError('Ya se le repuso dinero al pagador de esta compra — no se puede anular automáticamente. Revierte antes la reposición.');
    }
    const activeReturns = await prisma.supplierReturn.count({ where: { purchaseOrderId: orderId, voidedAt: null } });
    if (activeReturns > 0) {
      throw new BusinessError('Esta compra tiene devoluciones al proveedor. Anula primero esas devoluciones.');
    }

    // Se revierte en orden inverso al que se aplicó, para que cada paso
    // regrese el costo exactamente al valor que tenía justo antes de esa
    // línea (así, al deshacer todo, el producto queda igual que antes de
    // esta compra, sin importar cuántas líneas tocaron el mismo producto).
    const movements = await prisma.inventoryMovement.findMany({
      where: { referenceType: 'PURCHASE', referenceId: orderId, type: 'PURCHASE_IN' },
      orderBy: { createdAt: 'desc' },
    });
    if (movements.length === 0) throw new BusinessError('No se encontraron movimientos de esta compra para revertir.');

    // Si ya se le había pagado algo a este proveedor por esta compra, ese
    // dinero tiene que volver — si no, quedaría retirado para siempre por una
    // compra que ya no existe. Puede haber salido de Caja General o de una
    // caja del día específica (según cómo se pagó), así que hay que revisar
    // ambas fuentes. Si el pago ya se revirtió antes (revertPurchasePayment
    // dejó paidAmount en 0), no hay nada pendiente que devolver — evita
    // devolver el mismo dinero dos veces.
    const paidTreasuryMovements = Number(order.paidAmount) > 0
      ? await prisma.treasuryMovement.findMany({
        where: { referenceType: 'PURCHASE', referenceId: orderId, type: 'WITHDRAWAL' },
      })
      : [];
    const paidCashMovements = Number(order.paidAmount) > 0
      ? await prisma.cashMovement.findMany({
        where: { referenceType: 'PURCHASE', referenceId: orderId, type: 'WITHDRAWAL' },
      })
      : [];

    await prisma.$transaction(async (tx) => {
      for (const m of movements) {
        // Bloquea la fila del producto hasta terminar: el costo promedio se calcula
        // con el stock leído, y una venta simultánea no debe cambiarlo en medio.
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${m.productId} FOR UPDATE`;
        const product = await tx.product.findUnique({ where: { id: m.productId } });
        if (!product) continue;

        const stockBefore = Number(product.currentStock);
        const stockAfter = stockBefore - Number(m.quantity);
        const avgCostAfter = m.avgCostBefore != null ? Number(m.avgCostBefore) : Number(product.costPrice);

        await tx.product.update({
          where: { id: m.productId },
          data: { currentStock: stockAfter, costPrice: avgCostAfter },
        });

        await tx.inventoryMovement.create({
          data: {
            productId: m.productId,
            type: 'PURCHASE_VOID',
            quantity: -Number(m.quantity),
            quantityBefore: stockBefore,
            quantityAfter: stockAfter,
            unitCost: m.unitCost,
            avgCostBefore: Number(product.costPrice),
            avgCostAfter,
            referenceType: 'PURCHASE',
            referenceId: orderId,
            userId,
            notes: `Anulación OC ${order.orderNumber} — ${reason}`,
          },
        });
      }

      for (const pm of paidTreasuryMovements) {
        await treasuryService.recordMovementInTx(
          tx, 'DEPOSIT', Number(pm.amount),
          `Reversión pago (compra anulada): OC ${order.orderNumber} — ${order.supplier.businessName}`,
          userId, 'PURCHASE_VOID', orderId, pm.account,
        );
      }

      for (const cm of paidCashMovements) {
        // Si esa caja sigue abierta, el dinero vuelve a su cajón físico
        // (mismo arqueo del que salió). Si ya se cerró, no se le puede tocar
        // el conteo — se deposita a Caja General para no perder el dinero.
        const session = await tx.cashSession.findUnique({ where: { id: cm.cashSessionId } });
        if (session?.status === 'OPEN') {
          await tx.cashMovement.create({
            data: {
              cashSessionId: cm.cashSessionId, type: 'DEPOSIT', amount: cm.amount,
              reason: `Reversión pago (compra anulada): OC ${order.orderNumber} — ${order.supplier.businessName}`,
              referenceType: 'PURCHASE_VOID', referenceId: orderId,
            },
          });
        } else {
          await treasuryService.recordMovementInTx(
            tx, 'DEPOSIT', Number(cm.amount),
            `Reversión pago (compra anulada, caja ya cerrada): OC ${order.orderNumber} — ${order.supplier.businessName}`,
            userId, 'PURCHASE_VOID', orderId, 'CASH',
          );
        }
      }

      if (order.payerId && Number(order.payerAmount) > 0) {
        await payerLedgerService.recordMovementInTx(
          tx, order.payerId, 'ABONO', Number(order.payerAmount),
          `Reversión (compra anulada): OC ${order.orderNumber} — ${order.supplier.businessName}`,
          userId, 'PURCHASE_VOID', orderId,
        );
      }

      await tx.purchaseOrder.update({
        where: { id: orderId },
        data: { status: 'CANCELLED', voidedAt: new Date(), voidedById: userId, voidReason: reason },
      });

      // Esa compra ya no existe: el último costo pagado vuelve a ser el de la
      // compra anterior, y los lotes que ella creó no pueden seguir sumando
      // stock que ya no está (quedarían como vencimientos fantasma).
      // Los lotes que trajo esta compra se vacían (lo que no se vendió).
      const ownBatches = await tx.batch.findMany({ where: { purchaseOrderId: orderId, quantity: { gt: 0 } } });
      for (const b of ownBatches) {
        await inventoryAlertsService.consumeBatch(tx, b, Number(b.quantity), 'PURCHASE_VOID', {
          referenceType: 'PURCHASE', referenceId: orderId, userId, notes: `Compra ${order.orderNumber} anulada`,
        });
      }
      for (const productId of new Set(movements.map((m) => m.productId))) {
        await inventoryAlertsService.refreshLastPurchaseCost(tx, productId);
        await inventoryAlertsService.capBatchesToStock(tx, productId);
      }
    });

    if (paidTreasuryMovements.length > 0 || paidCashMovements.length > 0) emitEvent('erp:cash-updated');

    return this.getOrder(orderId);
  }

  /**
   * Corrige un error de registro donde una compra se marcó como pagada
   * (efectivo/Yape/etc.) cuando en realidad quedó a crédito — sin tocar
   * stock ni costo, que ya se aplicaron correctamente y pueden tener ventas
   * encima. Revierte solo el dinero: le devuelve a Caja General (o a la caja
   * del día, si de ahí salió) lo que se había retirado, borra cualquier pago
   * registrado en Cuentas por Pagar, y deja la orden en CREDIT con saldo
   * pendiente completo, tal como debió quedar desde el inicio.
   */
  async revertPurchasePayment(orderId: string, userId: string, reason: string) {
    const order = await prisma.purchaseOrder.findUnique({
      where: { id: orderId },
      include: { supplier: { select: { businessName: true } } },
    });
    if (!order) throw new NotFoundError('Orden de compra');
    if (order.voidedAt) throw new BusinessError('Esta compra ya fue anulada.');
    const hasPayerAmount = Number(order.payerAmount) > 0;
    const credited = Number(order.creditedAmount);
    if (Number(order.paidAmount) - credited <= 0.009 && !hasPayerAmount) throw new BusinessError('Esta compra no tiene ningún pago registrado.');
    if (hasPayerAmount && Number(order.payerReimbursedAmount) > 0) {
      throw new BusinessError('Ya se le repuso dinero al pagador de esta compra — no se puede revertir automáticamente. Revierte antes la reposición.');
    }

    const paidTreasuryMovements = await prisma.treasuryMovement.findMany({
      where: { referenceType: 'PURCHASE', referenceId: orderId, type: 'WITHDRAWAL' },
    });
    const paidCashMovements = await prisma.cashMovement.findMany({
      where: { referenceType: 'PURCHASE', referenceId: orderId, type: 'WITHDRAWAL' },
    });

    await prisma.$transaction(async (tx) => {
      for (const pm of paidTreasuryMovements) {
        await treasuryService.recordMovementInTx(
          tx, 'DEPOSIT', Number(pm.amount),
          `Reversión de pago (corrección — ${reason}): OC ${order.orderNumber} — ${order.supplier.businessName}`,
          userId, 'PURCHASE_PAYMENT_REVERT', orderId, pm.account,
        );
      }

      for (const cm of paidCashMovements) {
        const session = await tx.cashSession.findUnique({ where: { id: cm.cashSessionId } });
        if (session?.status === 'OPEN') {
          await tx.cashMovement.create({
            data: {
              cashSessionId: cm.cashSessionId, type: 'DEPOSIT', amount: cm.amount,
              reason: `Reversión de pago (corrección — ${reason}): OC ${order.orderNumber} — ${order.supplier.businessName}`,
              referenceType: 'PURCHASE_PAYMENT_REVERT', referenceId: orderId,
            },
          });
        } else {
          await treasuryService.recordMovementInTx(
            tx, 'DEPOSIT', Number(cm.amount),
            `Reversión de pago (corrección, caja ya cerrada): OC ${order.orderNumber} — ${order.supplier.businessName}`,
            userId, 'PURCHASE_PAYMENT_REVERT', orderId, 'CASH',
          );
        }
      }

      // Los pagos contra saldo pendiente (Cuentas por Pagar) también quedan
      // sin efecto — ya se devolvió el dinero arriba. Se marcan revertidos en
      // vez de borrarse: el estado de cuenta del proveedor debe poder seguir
      // mostrando que esta orden se pagó por error y luego se corrigió, con
      // quién y por qué — no que nunca hubo ningún pago.
      await tx.supplierPayment.updateMany({
        where: { purchaseOrderId: orderId, reversedAt: null },
        data: { reversedAt: new Date(), reversedById: userId, reversalReason: `Corrección de registro: ${reason}` },
      });

      if (hasPayerAmount) {
        await payerLedgerService.recordMovementInTx(
          tx, order.payerId!, 'ABONO', Number(order.payerAmount),
          `Reversión de pago (corrección — ${reason}): OC ${order.orderNumber} — financiamiento de pagador anulado`,
          userId, 'PURCHASE_PAYMENT_REVERT', orderId,
        );
      }

      await tx.purchaseOrder.update({
        where: { id: orderId },
        data: {
          // Las notas de crédito del proveedor no fueron dinero: se mantienen.
          paidAmount: credited,
          paymentStatus: credited >= Number(order.totalAmount) - 0.009 ? 'PAID' : credited > 0 ? 'PARTIAL' : 'CREDIT',
          ...(hasPayerAmount ? { payerId: null, payerAmount: 0 } : {}),
        },
      });
    });

    emitEvent('erp:cash-updated');
    return this.getOrder(orderId);
  }

  /**
   * Corrige una línea ya recibida: el producto, el costo unitario y/o si es
   * bonificación — sin necesidad de anular toda la orden ni tocar las demás
   * líneas correctas. Cubre casos como "se recibió mal el producto" (ej.
   * "Mayonesa 8g" cuando era "Mayonesa 50g") y también "se marcó con costo
   * cuando en realidad era una bonificación del proveedor" (o viceversa).
   *
   * Revierte el stock/costo de la línea tal como estaba (misma matemática
   * que anular, pero solo para esta línea) y vuelve a aplicarlo con los
   * valores corregidos. También recalcula el total de la orden — si el
   * costo o la bonificación cambia, lo que se le debe al proveedor cambia
   * con eso.
   */
  async correctReceivedLine(
    orderId: string,
    userId: string,
    productId: string,
    reason: string,
    changes: { toProductId?: string; unitCost?: number; isBonus?: boolean; quantity?: number },
  ) {
    const order = await prisma.purchaseOrder.findUnique({
      where: { id: orderId },
      include: { supplier: { select: { businessName: true } } },
    });
    if (!order) throw new NotFoundError('Orden de compra');
    if (order.voidedAt) throw new BusinessError('Esta compra ya fue anulada.');

    const toProductId = changes.toProductId ?? productId;

    const orderItem = await prisma.purchaseOrderItem.findFirst({
      where: { purchaseOrderId: orderId, productId },
    });
    if (!orderItem) throw new BusinessError('Esta orden no tiene ninguna línea de ese producto.');

    const newUnitCost = changes.unitCost ?? Number(orderItem.unitCost);
    const newIsBonus = changes.isBonus ?? orderItem.isBonus;
    const newQuantity = changes.quantity;
    if (newQuantity !== undefined && newQuantity <= 0) {
      throw new BusinessError('La cantidad debe ser mayor a 0.');
    }
    if (
      toProductId === productId && newUnitCost === Number(orderItem.unitCost) && newIsBonus === orderItem.isBonus
      && (newQuantity === undefined || newQuantity === Number(orderItem.receivedQty))
    ) {
      throw new BusinessError('No hay ningún cambio que aplicar — elige otro producto, cantidad, costo o marca de bonificación.');
    }

    const toProduct = await prisma.product.findUnique({ where: { id: toProductId } });
    if (!toProduct) throw new NotFoundError('Producto correcto');

    const fromProduct = await prisma.product.findUnique({ where: { id: productId } });
    if (!fromProduct) throw new NotFoundError(`Producto ${productId}`);

    // Más nuevo primero — si hubiera más de una recepción de este producto en
    // esta orden, cada una se revierte contra el costo que tenía justo antes
    // de ella (igual criterio que anular compra).
    const movements = await prisma.inventoryMovement.findMany({
      where: { referenceType: 'PURCHASE', referenceId: orderId, productId, type: 'PURCHASE_IN' },
      orderBy: { createdAt: 'desc' },
    });
    if (movements.length === 0) throw new BusinessError('Esta orden no tiene mercadería recibida de ese producto.');

    // Corregir la cantidad solo es seguro si hubo una única entrega de este
    // producto en esta orden — con varias entregas no hay forma de saber a
    // cuál de ellas pertenece el error sin más contexto.
    if (newQuantity !== undefined && movements.length > 1) {
      throw new BusinessError('Este producto se recibió en más de una entrega dentro de esta orden — la cantidad no se puede corregir automáticamente. Contacta soporte para revisarlo a mano.');
    }

    // Si ese producto tuvo OTRA compra o ajuste después de este, el
    // promedio ponderado ya avanzó sobre esos datos — revertir aquí
    // dejaría el costo actual mal calculado. Más seguro bloquear que
    // adivinar.
    const laterMovements = await prisma.inventoryMovement.findMany({
      where: {
        productId,
        type: { in: ['PURCHASE_IN', 'PURCHASE_VOID', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT'] },
        createdAt: { gt: movements[0].createdAt },
      },
    });
    if (laterMovements.length > 0) {
      throw new BusinessError('Este producto tuvo otra compra o ajuste de stock después de esta orden — no se puede corregir automáticamente sin arriesgar el costo promedio. Contacta soporte para revisarlo a mano.');
    }

    const totalQty = movements.reduce((s, m) => s + Number(m.quantity), 0);
    if (Number(fromProduct.currentStock) < totalQty) {
      throw new BusinessError(
        `No se puede corregir: el stock actual de "${fromProduct.name}" (${Number(fromProduct.currentStock)}) es menor a la cantidad de esta compra (${totalQty}) — probablemente ya se vendió de más sin contar con esta corrección.`,
      );
    }

    const changeNotes: string[] = [];
    if (toProductId !== productId) changeNotes.push(`producto → "${toProduct.name}"`);
    if (newQuantity !== undefined && newQuantity !== Number(orderItem.receivedQty)) changeNotes.push(`cantidad → ${newQuantity}`);
    if (newUnitCost !== Number(orderItem.unitCost)) changeNotes.push(`costo unit. → S/ ${newUnitCost.toFixed(2)}`);
    if (newIsBonus !== orderItem.isBonus) changeNotes.push(newIsBonus ? 'ahora es bonificación' : 'ya no es bonificación');
    const changeSummary = changeNotes.join(', ');

    await prisma.$transaction(async (tx) => {
      for (const m of movements) {
        // Bloquea la fila del producto hasta terminar: el costo promedio se calcula
        // con el stock leído, y una venta simultánea no debe cambiarlo en medio.
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
        const product = await tx.product.findUnique({ where: { id: productId } });
        if (!product) continue;

        const stockBefore = Number(product.currentStock);
        const stockAfter = stockBefore - Number(m.quantity);
        const avgCostAfter = m.avgCostBefore != null ? Number(m.avgCostBefore) : Number(product.costPrice);

        await tx.product.update({
          where: { id: productId },
          data: { currentStock: stockAfter, costPrice: avgCostAfter },
        });

        await tx.inventoryMovement.create({
          data: {
            productId,
            type: 'PURCHASE_VOID',
            quantity: -Number(m.quantity),
            quantityBefore: stockBefore,
            quantityAfter: stockAfter,
            unitCost: m.unitCost,
            avgCostBefore: Number(product.costPrice),
            avgCostAfter,
            referenceType: 'PURCHASE',
            referenceId: orderId,
            userId,
            notes: `Corrección de línea OC ${order.orderNumber} — ${reason} (${changeSummary})`,
          },
        });

        await this.applyPurchaseLine(tx, {
          productId: toProductId, quantity: newQuantity ?? Number(m.quantity), unitCost: newUnitCost, isBonus: newIsBonus,
          taxFactor: await this.orderTaxFactor(order),
        }, {
          userId, supplierId: order.supplierId, referenceId: orderId,
          notes: `Corrección de línea OC ${order.orderNumber} — ${reason} (${changeSummary})`,
        });
      }

      const finalReceivedQty = newQuantity ?? Number(orderItem.receivedQty);
      const newSubtotal = newIsBonus ? 0 : finalReceivedQty * newUnitCost;

      await tx.purchaseOrderItem.update({
        where: { id: orderItem.id },
        data: {
          productId: toProductId,
          receivedQty: finalReceivedQty,
          unitCost: newIsBonus ? 0 : newUnitCost,
          isBonus: newIsBonus,
          subtotal: newSubtotal,
        },
      });
      await tx.purchaseReceiptItem.updateMany({
        where: { receipt: { purchaseOrderId: orderId }, productId },
        data: {
          productId: toProductId,
          receivedQty: finalReceivedQty,
          unitCost: newIsBonus ? 0 : newUnitCost,
          isBonus: newIsBonus,
        },
      });

      // Lo que se le debe al proveedor por esta orden depende de sus líneas
      // — si esta corrección cambió el costo o la bonificación, el total
      // adeudado también debe cambiar.
      await this.recalcOrderTotals(tx, orderId);

      // Si la corrección cambió de producto, el original queda sin esta
      // compra: su último costo debe volver al de la compra anterior.
      if (toProductId !== productId) {
        await inventoryAlertsService.refreshLastPurchaseCost(tx, productId);
      }
    });

    emitEvent('erp:cash-updated');
    return this.getOrder(orderId);
  }

  /** Compras recibidas que todavía le deben algo al proveedor. */
  async listPayable(filters: { supplierId?: string; page: number; limit: number }) {
    const where: Record<string, unknown> = {
      status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] },
      paymentStatus: { not: 'PAID' },
    };
    if (filters.supplierId) where['supplierId'] = filters.supplierId;

    const [data, total] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where,
        include: {
          supplier: { select: { businessName: true } },
          user: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'asc' },
        skip: (filters.page - 1) * filters.limit,
        take: filters.limit,
      }),
      prisma.purchaseOrder.count({ where }),
    ]);

    return {
      data: data.map((o) => ({ ...o, outstanding: Number(o.totalAmount) - Number(o.paidAmount) })),
      pagination: { page: filters.page, limit: filters.limit, total, totalPages: Math.ceil(total / filters.limit) },
    };
  }

  /**
   * Registra el pago (total o parcial) de una compra a crédito ya recibida
   * — retira de la fuente elegida en cada "leg" (caja del día o Caja General,
   * y puede fraccionarse entre varias) en el momento real en que sale el
   * dinero, usando el registro histórico (SupplierPayment) para trazabilidad.
   */
  async payOrder(
    orderId: string, userId: string, legs: PurchasePaymentLeg[], reference?: string, notes?: string,
    // Si en vez de (o además de) pagar al contado, un tercero cubre esta
    // compra a crédito, esa porción no sale de Caja General — se abre/suma
    // como deuda de la empresa hacia él, igual que en Registrar Compra.
    payerId?: string, payerAmount?: number,
  ) {
    if (legs.some((l) => l.amount <= 0)) {
      throw new BusinessError('Cada forma de pago debe tener un monto mayor a 0.');
    }
    const legsSum = legs.reduce((sum, l) => sum + l.amount, 0);

    const order = await prisma.purchaseOrder.findUnique({
      where: { id: orderId },
      include: { supplier: { select: { businessName: true } } },
    });
    if (!order) throw new NotFoundError('Orden de compra');
    if (!['RECEIVED', 'PARTIALLY_RECEIVED'].includes(order.status)) {
      throw new BusinessError('Solo se pueden pagar compras que ya fueron recibidas.');
    }

    const payer = payerId ? await prisma.payer.findFirst({ where: { id: payerId, deletedAt: null } }) : null;
    if (payerId && !payer) throw new NotFoundError('Pagador');
    if (payer && order.payerId && order.payerId !== payer.id) {
      throw new BusinessError('Esta compra ya está financiada por otro pagador — no se puede asignar uno distinto.');
    }

    const outstanding = Number(order.totalAmount) - Number(order.paidAmount);
    if (outstanding <= 0.009) throw new BusinessError('Esta compra ya está pagada por completo.');

    const payerAmt = payer ? Math.max(0, Math.min(payerAmount ?? outstanding, outstanding)) : 0;
    const amount = legsSum + payerAmt;
    if (amount <= 0) throw new BusinessError('El monto debe ser mayor a 0.');
    if (amount > outstanding + 0.009) {
      throw new BusinessError(`El monto excede el saldo pendiente (S/ ${outstanding.toFixed(2)}).`);
    }

    await prisma.$transaction(async (tx) => {
      if (legsSum > 0) {
        await this.applyPurchasePaymentLegs(
          tx, orderId, Number(order.totalAmount), legs, userId,
          `Pago a proveedor: OC ${order.orderNumber} — ${order.supplier.businessName}`,
          { reference, notes },
        );
      }
      if (payer && payerAmt > 0) {
        const fresh = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        const newPaidAmount = Number(fresh.paidAmount) + payerAmt;
        const newStatus = newPaidAmount >= Number(fresh.totalAmount) - 0.009 ? 'PAID' as const
          : newPaidAmount > 0 ? 'PARTIAL' as const : 'CREDIT' as const;
        await tx.purchaseOrder.update({
          where: { id: orderId },
          data: {
            payerId: payer.id,
            payerAmount: Number(fresh.payerAmount) + payerAmt,
            paidAmount: newPaidAmount,
            paymentStatus: newStatus,
          },
        });
        await payerLedgerService.recordMovementInTx(
          tx, payer.id, 'CARGO', payerAmt,
          `Compra financiada (pago posterior): OC ${order.orderNumber} — ${order.supplier.businessName}`,
          userId, 'PURCHASE', orderId,
        );
      }
    });

    if (legsSum > 0) emitEvent('erp:cash-updated');
    return this.getOrder(orderId);
  }

  /* ─── Pagadores (terceros que pusieron el dinero de una compra) ─────────── */

  async listConsignees() {
    return prisma.consignee.findMany({
      where: { isActive: true }, select: { id: true, name: true, documentNumber: true }, orderBy: { name: 'asc' },
    });
  }

  async listPayers() {
    const payers = await prisma.payer.findMany({
      where: { deletedAt: null },
      orderBy: { name: 'asc' },
    });
    const [balances, openOrders] = await Promise.all([
      payerLedgerService.getBalances(payers.map((p) => p.id)),
      prisma.purchaseOrder.findMany({
        where: { payerId: { not: null }, voidedAt: null, payerAmount: { gt: prisma.purchaseOrder.fields.payerReimbursedAmount } },
        select: { payerId: true, payerAmount: true, payerReimbursedAmount: true, createdAt: true },
      }),
    ]);

    const aggByPayer = new Map<string, { orderCount: number; aging: Record<AgingBucket, number> }>();
    for (const o of openOrders) {
      const outstanding = Number(o.payerAmount) - Number(o.payerReimbursedAmount);
      const bucket = getAgingBucket(o.createdAt);
      const entry = aggByPayer.get(o.payerId!) ?? { orderCount: 0, aging: emptyAgingSummary() };
      entry.orderCount += 1;
      entry.aging[bucket] += outstanding;
      aggByPayer.set(o.payerId!, entry);
    }

    return payers.map((p) => {
      const totalOwed = balances.get(p.id) ?? 0;
      const agg = aggByPayer.get(p.id) ?? { orderCount: 0, aging: emptyAgingSummary() };
      return {
        ...p,
        totalOwed,
        orderCount: agg.orderCount,
        aging: agg.aging,
        overLimit: Number(p.creditLimit) > 0 && totalOwed > Number(p.creditLimit),
      };
    });
  }

  async createPayer(data: { name: string; phone?: string | null; notes?: string | null; creditLimit?: number }) {
    if (!data.name.trim()) throw new BusinessError('El nombre es obligatorio.');
    return prisma.payer.create({
      data: { name: data.name.trim(), phone: data.phone, notes: data.notes, creditLimit: data.creditLimit ?? 0 },
    });
  }

  async updatePayer(id: string, data: { name?: string; phone?: string | null; notes?: string | null; isActive?: boolean; creditLimit?: number }) {
    const payer = await prisma.payer.findFirst({ where: { id, deletedAt: null } });
    if (!payer) throw new NotFoundError('Pagador');
    return prisma.payer.update({ where: { id }, data });
  }

  // Mismo mecanismo de amortización FIFO que payToSupplier, pero contra las
  // compras que este pagador financió y que la empresa todavía no le repuso
  // (payerAmount, no totalAmount — puede haber financiado solo una parte).
  async payToPayer(payerId: string, userId: string, legs: PurchasePaymentLeg[], reference?: string, notes?: string) {
    const amount = legs.reduce((sum, l) => sum + l.amount, 0);
    if (amount <= 0) throw new BusinessError('El monto debe ser mayor a 0.');
    if (legs.some((l) => l.amount <= 0)) {
      throw new BusinessError('Cada forma de pago debe tener un monto mayor a 0.');
    }

    const payer = await prisma.payer.findFirst({ where: { id: payerId, deletedAt: null } });
    if (!payer) throw new NotFoundError('Pagador');

    const openOrders = await prisma.purchaseOrder.findMany({
      where: { payerId, voidedAt: null, payerAmount: { gt: prisma.purchaseOrder.fields.payerReimbursedAmount } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, payerAmount: true, payerReimbursedAmount: true },
    });
    const orders = openOrders.map((o) => ({ id: o.id, outstanding: Number(o.payerAmount) - Number(o.payerReimbursedAmount) }));
    const totalOutstanding = orders.reduce((s, o) => s + o.outstanding, 0);
    if (totalOutstanding <= 0.009) throw new BusinessError('No hay compras pendientes de reponer a este pagador.');
    if (amount > totalOutstanding + 0.009) {
      throw new BusinessError(`El monto excede lo que se le debe a este pagador (S/ ${totalOutstanding.toFixed(2)}).`);
    }

    const allocations = this.allocatePaymentAcrossOrders(orders, legs);

    await prisma.$transaction(async (tx) => {
      const batch = await tx.payerRepaymentBatch.create({
        data: { payerId, userId, totalAmount: amount, reference, notes },
      });

      const byOrder = new Map<string, number>();
      const rowsByLeg = new Map<number, string[]>();
      for (const a of allocations) {
        const row = await tx.payerRepayment.create({
          data: {
            payerId, purchaseOrderId: a.orderId, userId, amount: a.amount,
            method: legs[a.legIndex].method as never, reference, notes, batchId: batch.id,
          },
        });
        rowsByLeg.set(a.legIndex, [...(rowsByLeg.get(a.legIndex) ?? []), row.id]);
        byOrder.set(a.orderId, (byOrder.get(a.orderId) ?? 0) + a.amount);
      }

      for (const [orderId, allocated] of byOrder) {
        const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        await tx.purchaseOrder.update({
          where: { id: orderId },
          data: { payerReimbursedAmount: Number(order.payerReimbursedAmount) + allocated },
        });
      }

      const description = `Reposición a ${payer.name} — ${byOrder.size} compra(s)`;
      await payerLedgerService.recordMovementInTx(tx, payerId, 'ABONO', amount, description, userId, 'PAYER_REPAYMENT_BATCH', batch.id);

      const usedPerLeg = new Map<number, number>();
      for (const a of allocations) usedPerLeg.set(a.legIndex, (usedPerLeg.get(a.legIndex) ?? 0) + a.amount);

      for (const [legIndex, legAmount] of usedPerLeg) {
        const leg = legs[legIndex];
        let cashSession = null;
        if (leg.method === 'CASH' && leg.cashSessionId) {
          cashSession = await tx.cashSession.findFirst({ where: { id: leg.cashSessionId, status: 'OPEN' } });
        }
        if (cashSession) {
          await tx.cashMovement.create({
            data: {
              cashSessionId: cashSession.id, type: 'WITHDRAWAL', amount: legAmount, reason: description,
              referenceType: 'PAYER_REPAYMENT_BATCH', referenceId: batch.id,
            },
          });
          await tx.payerRepayment.updateMany({ where: { id: { in: rowsByLeg.get(legIndex) ?? [] } }, data: { cashSessionId: cashSession.id } });
        } else {
          await treasuryService.recordMovementInTx(
            tx, 'WITHDRAWAL', legAmount, description, userId, 'PAYER_REPAYMENT_BATCH', batch.id, methodToAccount(leg.method),
          );
        }
      }

      return batch;
    });

    emitEvent('erp:cash-updated');
    return this.getPayerStatement(payerId);
  }

  async getPayerStatement(payerId: string) {
    const payer = await prisma.payer.findUnique({ where: { id: payerId } });
    if (!payer) throw new NotFoundError('Pagador');

    const [openOrders, recentRepayments, totalOwed] = await Promise.all([
      prisma.purchaseOrder.findMany({
        where: { payerId, voidedAt: null, payerAmount: { gt: prisma.purchaseOrder.fields.payerReimbursedAmount } },
        orderBy: { createdAt: 'asc' },
        include: { supplier: { select: { businessName: true } } },
      }),
      prisma.payerRepayment.findMany({
        where: { payerId },
        orderBy: { paidAt: 'desc' },
        take: 30,
        include: {
          purchaseOrder: { select: { orderNumber: true } },
          user: { select: { firstName: true, lastName: true } },
          reversedBy: { select: { firstName: true, lastName: true } },
          cashSession: { select: { cashRegister: { select: { name: true } } } },
        },
      }),
      payerLedgerService.getBalance(payerId),
    ]);

    const aging = emptyAgingSummary();
    const debts = openOrders.map((o) => {
      const outstanding = Number(o.payerAmount) - Number(o.payerReimbursedAmount);
      const bucket = getAgingBucket(o.createdAt);
      aging[bucket] += outstanding;
      return {
        orderId: o.id,
        orderNumber: o.orderNumber,
        date: o.receivedDate ?? o.createdAt,
        supplierName: o.supplier.businessName,
        totalAmount: Number(o.totalAmount),
        payerAmount: Number(o.payerAmount),
        reimbursedAmount: Number(o.payerReimbursedAmount),
        outstanding,
        agingBucket: bucket,
      };
    });

    return {
      payer: { id: payer.id, name: payer.name, phone: payer.phone, creditLimit: Number(payer.creditLimit) },
      totalOwed,
      overLimit: Number(payer.creditLimit) > 0 && totalOwed > Number(payer.creditLimit),
      aging,
      debts,
      recentRepayments: recentRepayments.map((p) => ({
        id: p.id, paidAt: p.paidAt, amount: Number(p.amount), method: p.method,
        reference: p.reference, notes: p.notes, batchId: p.batchId,
        cashRegisterName: p.cashSession?.cashRegister.name ?? null,
        orderNumber: p.purchaseOrder.orderNumber,
        user: `${p.user.firstName} ${p.user.lastName}`,
        reversedAt: p.reversedAt, reversalReason: p.reversalReason,
        reversedBy: p.reversedBy ? `${p.reversedBy.firstName} ${p.reversedBy.lastName}` : null,
      })),
    };
  }

  /* ─── Reversión de pagos/reposiciones ya registrados ─────────────────────
   * A diferencia de revertPurchasePayment (que corrige "esta orden nunca
   * debió marcarse como pagada" y deshace TODO su saldo pagado), estas dos
   * funciones revierten UN evento de pago puntual — un batch completo, tal
   * como quedó armado al pagarse (por monto, repartido en varias OC) — sin
   * tocar el resto del historial. Nunca se borra la fila: se marca revertida
   * (quién, cuándo, por qué) para que el estado de cuenta siga mostrando que
   * ese pago existió y fue corregido, en vez de desaparecer sin dejar rastro.
   */

  async revertSupplierPaymentBatch(batchId: string, userId: string, reason: string) {
    if (!reason?.trim()) throw new BusinessError('Indica el motivo de la reversión.');
    const batch = await prisma.supplierPaymentBatch.findUnique({
      where: { id: batchId },
      include: { supplier: { select: { businessName: true } }, payments: true },
    });
    if (!batch) throw new NotFoundError('Lote de pago');
    if (batch.reversedAt) throw new BusinessError('Este pago ya fue revertido antes.');

    const activePayments = batch.payments.filter((p) => !p.reversedAt);
    if (activePayments.length === 0) throw new BusinessError('Este pago ya fue revertido antes.');

    const treasuryMovements = await prisma.treasuryMovement.findMany({
      where: { referenceType: 'PURCHASE_PAYMENT_BATCH', referenceId: batchId, type: 'WITHDRAWAL' },
    });
    const cashMovements = await prisma.cashMovement.findMany({
      where: { referenceType: 'PURCHASE_PAYMENT_BATCH', referenceId: batchId, type: 'WITHDRAWAL' },
    });

    const description = `Reversión de pago a proveedor (${batch.supplier.businessName}) — ${reason}`;

    await prisma.$transaction(async (tx) => {
      const byOrder = new Map<string, number>();
      for (const p of activePayments) byOrder.set(p.purchaseOrderId, (byOrder.get(p.purchaseOrderId) ?? 0) + Number(p.amount));

      for (const [orderId, reverted] of byOrder) {
        const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        const newPaidAmount = Math.max(0, Number(order.paidAmount) - reverted);
        const newStatus = newPaidAmount <= 0.009 ? 'CREDIT' : newPaidAmount >= Number(order.totalAmount) - 0.009 ? 'PAID' : 'PARTIAL';
        await tx.purchaseOrder.update({ where: { id: orderId }, data: { paidAmount: newPaidAmount, paymentStatus: newStatus } });
      }

      for (const pm of treasuryMovements) {
        await treasuryService.recordMovementInTx(tx, 'DEPOSIT', Number(pm.amount), description, userId, 'PURCHASE_PAYMENT_BATCH_REVERT', batchId, pm.account);
      }
      for (const cm of cashMovements) {
        const session = await tx.cashSession.findUnique({ where: { id: cm.cashSessionId } });
        if (session?.status === 'OPEN') {
          await tx.cashMovement.create({
            data: { cashSessionId: cm.cashSessionId, type: 'DEPOSIT', amount: cm.amount, reason: description, referenceType: 'PURCHASE_PAYMENT_BATCH_REVERT', referenceId: batchId },
          });
        } else {
          await treasuryService.recordMovementInTx(tx, 'DEPOSIT', Number(cm.amount), `${description} (caja ya cerrada)`, userId, 'PURCHASE_PAYMENT_BATCH_REVERT', batchId, 'CASH');
        }
      }

      await tx.supplierPayment.updateMany({
        where: { batchId, reversedAt: null },
        data: { reversedAt: new Date(), reversedById: userId, reversalReason: reason },
      });
      await tx.supplierPaymentBatch.update({
        where: { id: batchId },
        data: { reversedAt: new Date(), reversedById: userId, reversalReason: reason },
      });
    });

    emitEvent('erp:cash-updated');
    return this.getSupplierStatement(batch.supplierId);
  }

  async revertPayerRepaymentBatch(batchId: string, userId: string, reason: string) {
    if (!reason?.trim()) throw new BusinessError('Indica el motivo de la reversión.');
    const batch = await prisma.payerRepaymentBatch.findUnique({
      where: { id: batchId },
      include: { payer: { select: { name: true } }, payments: true },
    });
    if (!batch) throw new NotFoundError('Lote de reposición');
    if (batch.reversedAt) throw new BusinessError('Esta reposición ya fue revertida antes.');

    const activePayments = batch.payments.filter((p) => !p.reversedAt);
    if (activePayments.length === 0) throw new BusinessError('Esta reposición ya fue revertida antes.');

    const treasuryMovements = await prisma.treasuryMovement.findMany({
      where: { referenceType: 'PAYER_REPAYMENT_BATCH', referenceId: batchId, type: 'WITHDRAWAL' },
    });
    const cashMovements = await prisma.cashMovement.findMany({
      where: { referenceType: 'PAYER_REPAYMENT_BATCH', referenceId: batchId, type: 'WITHDRAWAL' },
    });

    const description = `Reversión de reposición a ${batch.payer.name} — ${reason}`;
    const totalReverted = activePayments.reduce((s, p) => s + Number(p.amount), 0);

    await prisma.$transaction(async (tx) => {
      const byOrder = new Map<string, number>();
      for (const p of activePayments) byOrder.set(p.purchaseOrderId, (byOrder.get(p.purchaseOrderId) ?? 0) + Number(p.amount));

      for (const [orderId, reverted] of byOrder) {
        const order = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId } });
        await tx.purchaseOrder.update({
          where: { id: orderId },
          data: { payerReimbursedAmount: Math.max(0, Number(order.payerReimbursedAmount) - reverted) },
        });
      }

      for (const pm of treasuryMovements) {
        await treasuryService.recordMovementInTx(tx, 'DEPOSIT', Number(pm.amount), description, userId, 'PAYER_REPAYMENT_BATCH_REVERT', batchId, pm.account);
      }
      for (const cm of cashMovements) {
        const session = await tx.cashSession.findUnique({ where: { id: cm.cashSessionId } });
        if (session?.status === 'OPEN') {
          await tx.cashMovement.create({
            data: { cashSessionId: cm.cashSessionId, type: 'DEPOSIT', amount: cm.amount, reason: description, referenceType: 'PAYER_REPAYMENT_BATCH_REVERT', referenceId: batchId },
          });
        } else {
          await treasuryService.recordMovementInTx(tx, 'DEPOSIT', Number(cm.amount), `${description} (caja ya cerrada)`, userId, 'PAYER_REPAYMENT_BATCH_REVERT', batchId, 'CASH');
        }
      }

      // Deshace el ABONO original con un CARGO — la empresa vuelve a deberle
      // este monto al pagador, tal como antes de la reposición errónea.
      await payerLedgerService.recordMovementInTx(tx, batch.payerId, 'CARGO', totalReverted, description, userId, 'PAYER_REPAYMENT_BATCH_REVERT', batchId);

      await tx.payerRepayment.updateMany({
        where: { batchId, reversedAt: null },
        data: { reversedAt: new Date(), reversedById: userId, reversalReason: reason },
      });
      await tx.payerRepaymentBatch.update({
        where: { id: batchId },
        data: { reversedAt: new Date(), reversedById: userId, reversalReason: reason },
      });
    });

    emitEvent('erp:cash-updated');
    return this.getPayerStatement(batch.payerId);
  }
}

export const purchasesService = new PurchasesService();
