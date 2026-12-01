import { PaymentMethod, DocumentType, Prisma } from '@prisma/client';
import { prisma } from '../../database/client';
import { NotFoundError, BusinessError } from '../../utils/errors';
import { logger } from '../../config/logger';
import { redis } from '../../config/redis';
import { emitEvent } from '../../config/socket';
import { getSettingValues } from '../../utils/settings';
import { couponsService } from '../coupons/coupons.service';
import { withSaleNumber } from '../../utils/sequence';
import { inventoryAlertsService } from '../inventory/inventory-alerts.service';
import { cardCommission, isCardMethod } from '../../utils/commission';
import { isGroupPromo, promoCount, promoTotal, savingsByPromotion } from '../promotions/promoMath';

interface SaleItemInput {
  productId: string;
  quantity: number;
  unitPrice?: number;
  discountAmount?: number;
  discountPercent?: number;
  productName?: string;
  // true = se vende la presentación paquete/caja del producto (Product.packSize):
  // quantity cuenta paquetes y el stock baja quantity × packSize unidades.
  sellAsPack?: boolean;
  // true = permitir vender más de lo que dice el sistema: la diferencia entra
  // como ajuste automático de inventario (ver create).
  autoAdjust?: boolean;
  // Promo con la que entró la línea. promoGroup junta las líneas de UNA promo
  // armada (combo fijo, paquete a elegir…) y promoCount dice cuántas veces
  // entra; ver validatePromoGroups.
  promotionId?: string;
  promoGroup?: string;
  promoCount?: number;
}

interface BottleDepositItemInput {
  productId: string;
  quantity: number;
  paid: boolean;
  debtorLabel?: string;
}

interface SalePaymentInput {
  method: PaymentMethod;
  amount: number;
  reference?: string;
  cardLast4?: string;
}

export interface CreateSaleInput {
  cashSessionId: string;
  cashierId: string;
  customerId?: string;
  documentType?: DocumentType;
  items: SaleItemInput[];
  payments: SalePaymentInput[];
  discountAmount?: number;
  discountPercent?: number;
  isCredit?: boolean;
  notes?: string;
  // Lo que el cliente entregó en total (ej. S/ 100 para una venta de S/ 50).
  // Los pagos se guardan netos (hasta el total) para que el arqueo cuadre;
  // este monto es solo para poder reimprimir el ticket con "Recibido" y "Vuelto".
  amountTendered?: number;
  couponCode?: string;
  pointsToRedeem?: number;
  isOfflineSync?: boolean;
  offlineCreatedAt?: Date;
  clientSaleId?: string;
  bottleDeposits?: BottleDepositItemInput[];
}

export interface ReturnSaleInput {
  reason: string;
  refundMethod: PaymentMethod;
  items: { saleItemId: string; quantity: number }[];
  notes?: string;
}

export interface ListSalesQuery {
  page: number;
  limit: number;
  cashSessionId?: string;
  cashierId?: string;
  customerId?: string;
  dateFrom?: Date;
  dateTo?: Date;
  status?: string;
  search?: string;
  paymentMethod?: PaymentMethod;
  documentType?: DocumentType;
  isCredit?: boolean;
  minTotal?: number;
  maxTotal?: number;
  sortBy?: 'createdAt' | 'totalAmount' | 'saleNumber';
  sortOrder?: 'asc' | 'desc';
}

function buildSalesOrderBy(sortBy?: ListSalesQuery['sortBy'], sortOrder?: ListSalesQuery['sortOrder']): Prisma.SaleOrderByWithRelationInput {
  const order = sortOrder ?? 'desc';
  if (sortBy === 'totalAmount') return { totalAmount: order };
  if (sortBy === 'saleNumber') return { saleNumber: order };
  return { createdAt: order };
}

function buildSalesWhere(query: Omit<ListSalesQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>): Prisma.SaleWhereInput {
  const { cashSessionId, cashierId, customerId, dateFrom, dateTo, status, search, paymentMethod, documentType, isCredit, minTotal, maxTotal } = query;

  return {
    ...(cashSessionId ? { cashSessionId } : {}),
    ...(cashierId ? { cashierId } : {}),
    ...(customerId ? { customerId } : {}),
    ...(status ? { status: status as never } : {}),
    ...(documentType ? { documentType } : {}),
    ...(isCredit !== undefined ? { isCredit } : {}),
    ...(paymentMethod ? { payments: { some: { method: paymentMethod } } } : {}),
    ...(dateFrom || dateTo
      ? {
          createdAt: {
            ...(dateFrom ? { gte: dateFrom } : {}),
            ...(dateTo ? { lte: dateTo } : {}),
          },
        }
      : {}),
    ...((minTotal !== undefined || maxTotal !== undefined)
      ? {
          totalAmount: {
            ...(minTotal !== undefined ? { gte: minTotal } : {}),
            ...(maxTotal !== undefined ? { lte: maxTotal } : {}),
          },
        }
      : {}),
    ...(search
      ? {
          OR: [
            { saleNumber: { contains: search, mode: 'insensitive' } },
            { documentNumber: { contains: search, mode: 'insensitive' } },
            { customer: { firstName: { contains: search, mode: 'insensitive' } } },
            { customer: { lastName: { contains: search, mode: 'insensitive' } } },
            { customer: { businessName: { contains: search, mode: 'insensitive' } } },
            { customer: { taxId: { contains: search, mode: 'insensitive' } } },
            { cashier: { firstName: { contains: search, mode: 'insensitive' } } },
            { cashier: { lastName: { contains: search, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
}

export class SalesService {
  /**
   * Revisa que cada promo armada del carrito sea de verdad la promo: los
   * productos y cantidades que pide (en un combo fijo, exactas), la
   * presentación (unidad o paquete) y que se cobre lo que cuesta la promo.
   */
  private async validatePromoGroups(items: SaleItemInput[], products: Array<{ id: string; name: string; salePrice: unknown; packPrice: unknown }>) {
    const groups = new Map<string, SaleItemInput[]>();
    for (const i of items) if (i.promoGroup) groups.set(i.promoGroup, [...(groups.get(i.promoGroup) ?? []), i]);
    if (groups.size === 0) return;
    const ids = [...new Set([...groups.values()].flat().map((i) => i.promotionId).filter((x): x is string => !!x))];
    const promos = await prisma.promotion.findMany({ where: { id: { in: ids } }, include: { products: true } });
    for (const lines of groups.values()) {
      const promo = promos.find((p) => p.id === lines[0].promotionId);
      if (!promo || !isGroupPromo(promo.type) || lines.some((l) => l.promotionId !== promo.id)) {
        throw new BusinessError('Una promo del carrito ya no existe. Quítala y vuelve a agregarla.');
      }
      if (!promo.isActive) throw new BusinessError(`La promo "${promo.name}" ya no está activa. Quítala del carrito.`);
      const picks = lines.map((l) => {
        const row = promo.products.find((pp) => pp.productId === l.productId);
        if (!row || !!row.asPack !== !!l.sellAsPack) {
          throw new BusinessError(`"${promo.name}" no coincide con la promo. Quítala y vuelve a agregarla.`);
        }
        const product = products.find((p) => p.id === l.productId)!;
        const price = l.unitPrice ?? (l.sellAsPack ? Number(product.packPrice) : Number(product.salePrice));
        return { productId: l.productId, qty: l.quantity, price, charged: (price - (l.discountAmount ?? 0)) * l.quantity };
      });
      const def = {
        type: promo.type, value: Number(promo.value), buyQuantity: promo.buyQuantity, getQuantity: promo.getQuantity,
        products: promo.products.map((pp) => ({ productId: pp.productId, quantity: pp.quantity })),
      };
      const count = promoCount(def, picks);
      if (count === null || count !== (lines[0].promoCount ?? count)) {
        throw new BusinessError(`"${promo.name}" no está completa o no coincide con la promo. Quítala y vuelve a agregarla.`);
      }
      const expected = promoTotal(def, picks, count);
      const charged = picks.reduce((s, k) => s + k.charged, 0);
      if (Math.abs(charged - expected) > 0.011) {
        throw new BusinessError(`"${promo.name}" debe cobrarse S/ ${expected.toFixed(2)} y en el carrito suma S/ ${charged.toFixed(2)}. Quítala y vuelve a agregarla.`);
      }
    }
  }

  // Una venta reenviada con el mismo clientSaleId (típico de la cola sin
  // internet: el servidor la guardó pero la respuesta no llegó y el equipo la
  // vuelve a mandar) devuelve la venta ya creada en vez de duplicarla. La
  // marca vive 30 días en Redis; si Redis no está, la venta se procesa igual.
  async create(input: CreateSaleInput) {
    if (!input.clientSaleId) return this.createOnce(input);
    const key = `sale:client:${input.clientSaleId}`;
    let reserved = false;
    try {
      const existing = await redis.get(key);
      if (existing && existing !== 'pending') return this.getById(existing);
      reserved = (await redis.set(key, 'pending', 'EX', 120, 'NX')) === 'OK';
      if (!reserved) throw new BusinessError('Esta venta ya se está registrando. Espera unos segundos.');
    } catch (err) {
      if (err instanceof BusinessError) throw err;
      return this.createOnce(input); // Redis caído
    }
    try {
      const sale = await this.createOnce(input);
      await redis.set(key, sale.id, 'EX', 30 * 24 * 3600).catch(() => {});
      return sale;
    } catch (err) {
      if (reserved) await redis.del(key).catch(() => {});
      throw err;
    }
  }

  private async createOnce(input: CreateSaleInput) {
    // Verificar sesión de caja abierta — excepto al sincronizar una venta
    // hecha offline: para entonces el cajero pudo haber cerrado la caja sin
    // saber que esa venta seguía pendiente de subir, y bloquearla la dejaría
    // atascada en la cola para siempre. Ese caso queda fuera del arqueo de
    // esa sesión (limitación conocida y aceptada del modo offline).
    let cashSession = input.isOfflineSync
      ? await prisma.cashSession.findUnique({ where: { id: input.cashSessionId } })
      : await prisma.cashSession.findFirst({ where: { id: input.cashSessionId, status: 'OPEN' } });

    // El POS puede quedarse con el id de una sesión que ya se cerró (se cerró y
    // reabrió la caja desde otra pantalla o equipo con el POS abierto, o pasó el
    // turno). Si esa MISMA caja tiene hoy una sesión abierta, la venta va a esa
    // — no hay motivo para frenar al cajero con "no hay caja abierta" cuando sí hay.
    if (!cashSession) {
      const stale = await prisma.cashSession.findUnique({ where: { id: input.cashSessionId } });
      if (stale) {
        const current = await prisma.cashSession.findFirst({
          where: { cashRegisterId: stale.cashRegisterId, status: 'OPEN' }, orderBy: { openedAt: 'desc' },
        });
        if (current) {
          logger.info({ from: stale.id, to: current.id }, 'Venta redirigida a la sesión de caja abierta actual');
          cashSession = current;
          input.cashSessionId = current.id;
        }
      }
    }
    if (!cashSession) {
      throw new BusinessError('No hay una sesión de caja abierta. Abra la caja para procesar ventas.');
    }
    const paymentsSum = input.payments.reduce((sum, p) => sum + p.amount, 0);
    const amountTendered = Math.max(input.amountTendered ?? 0, paymentsSum);

    // Obtener productos con lock para concurrencia. OJO: varias líneas de
    // "venta excepcional" (comodín) comparten a propósito el mismo productId
    // real (ver split('#') en el frontend) — dedupear antes de comparar
    // tamaños, si no, dos líneas de comodín ya bastan para que Prisma
    // devuelva un producto "de menos" y dispare "no encontrado" en falso.
    const productIds = input.items.map((i) => i.productId);
    const uniqueProductIds = [...new Set(productIds)];
    const products = await prisma.product.findMany({
      where: { id: { in: uniqueProductIds }, deletedAt: null, status: 'ACTIVE' },
      include: { taxRate: true },
    });

    if (products.length !== uniqueProductIds.length) {
      const found = products.map((p) => p.id);
      const missing = uniqueProductIds.filter((id) => !found.includes(id));
      throw new BusinessError(`Productos no encontrados: ${missing.join(', ')}`);
    }

    // Verificar stock suficiente — al sincronizar una venta offline se deja
    // pasar igual aunque quede negativo (se pudo vender lo mismo en otra caja
    // mientras no había internet); se marca con una alerta de stock para que
    // alguien lo revise, en vez de perder la venta ya cobrada al cliente.
    // Unidades de stock por línea: un paquete descuenta packSize unidades.
    // Se suma por producto porque la misma venta puede llevar unidades
    // sueltas y un paquete del mismo producto.
    const unitsPerSaleOf = (item: SaleItemInput) => {
      if (!item.sellAsPack) return 1;
      const product = products.find((p) => p.id === item.productId)!;
      if (!product.packSize || product.packPrice == null) {
        throw new BusinessError(`"${product.name}" no se vende por paquete.`);
      }
      return product.packSize;
    };
    const unitsNeeded = new Map<string, number>();
    for (const item of input.items) {
      unitsNeeded.set(item.productId, (unitsNeeded.get(item.productId) ?? 0) + item.quantity * unitsPerSaleOf(item));
    }
    // Productos que el cajero marcó para vender aunque el sistema no tenga
    // stock (mercadería que sí está en físico pero no se registró en compras):
    // se repone lo que falta con un ajuste automático y el stock queda en 0.
    const autoAdjustIds = new Set(input.items.filter((i) => i.autoAdjust).map((i) => i.productId));
    const stockShortfall = new Map<string, number>();
    for (const [productId, needed] of unitsNeeded) {
      const product = products.find((p) => p.id === productId)!;
      if (product.isMiscItem) continue; // no maneja stock — venta excepcional de algo fuera de catálogo
      const stockNow = Number(product.currentStock);
      if (stockNow < needed) {
        if (autoAdjustIds.has(productId)) {
          stockShortfall.set(productId, needed - stockNow);
        } else if (!input.isOfflineSync) {
          throw new BusinessError(
            `Stock insuficiente para "${product.name}". Disponible: ${product.currentStock} unidad(es), solicitado: ${needed}.`,
          );
        }
      }
    }
    // Costo de lo vendido: siempre el costo del producto (promedio ponderado),
    // incluso si se vende sin stock. Antes, en ventas sin stock se usaba
    // lastPurchaseCost, pero ese campo puede quedar en la unidad de COMPRA
    // (ej. un saco de S/ 81) mientras el producto se vende por kg (S/ 9/kg), y
    // la venta quedaba con un costo 9 veces mayor que hundía el margen del día.
    // Respaldo: sólo si el producto no tiene ningún costo (0), para no mostrar
    // 100% de margen; ahí sí vale el último costo pagado.
    const unitCostOf = (product: (typeof products)[number]) =>
      Number(product.costPrice) > 0 || product.lastPurchaseCost == null
        ? Number(product.costPrice)
        : Number(product.lastPurchaseCost);

    // Promos armadas: cada grupo tiene que ser exactamente la promo (un combo
    // fijo con sus cantidades, un paquete a elegir completo) y cobrar lo que
    // dice la promo. Al sincronizar una venta offline no se bloquea: ya se
    // cobró al cliente (la promo pudo vencer mientras no había internet).
    if (!input.isOfflineSync) await this.validatePromoGroups(input.items, products);

    // Envases: sólo se puede cobrar/prestar garantía de un producto que
    // realmente está en esta venta y que de verdad maneja envase retornable.
    for (const bd of input.bottleDeposits ?? []) {
      const product = products.find((p) => p.id === bd.productId);
      if (!product || !input.items.some((i) => i.productId === bd.productId)) {
        throw new BusinessError('El envase debe corresponder a un producto que está en esta venta.');
      }
      if (Number(product.bottleDeposit) <= 0) {
        throw new BusinessError(`"${product.name}" no maneja garantía de envase.`);
      }
    }

    // Calcular totales
    let subtotal = 0;
    const saleItems = input.items.map((item) => {
      const product = products.find((p) => p.id === item.productId)!;
      const unitsPerSale = unitsPerSaleOf(item);
      const isPack = unitsPerSale > 1;
      const unitPrice = item.unitPrice ?? (isPack ? Number(product.packPrice) : Number(product.salePrice));
      const discountAmt = item.discountAmount ?? (unitPrice * (item.discountPercent ?? 0)) / 100;
      const effectivePrice = unitPrice - discountAmt;
      const itemSubtotal = effectivePrice * item.quantity;
      subtotal += itemSubtotal;

      return {
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: effectivePrice,
        originalPrice: unitPrice,
        discountAmount: discountAmt,
        discountPercent: item.discountPercent ?? 0,
        taxRate: product.taxRate ? Number(product.taxRate.rate) : 0.18,
        subtotal: itemSubtotal,
        // Costo promedio de este producto en el momento exacto de la venta —
        // para poder calcular el margen real de esta venta después, aunque
        // el costo del producto siga cambiando con compras futuras.
        // El producto comodín (isMiscItem) no tiene costo real: cada venta es
        // algo distinto con un monto libre que el cajero escribe a mano, y su
        // costPrice en products (ver getOrCreateMiscItem) queda en 0 — usarlo
        // tal cual mostraría 100% de margen en cada venta "Otros/Varios", que
        // infla el profit de forma irreal. Se asume un margen fijo de 15%
        // (costo = 85% del precio cobrado) en vez de 0 de costo o "sin datos"
        // — una aproximación razonable, no exacta, pero más realista que 100%.
        // Un paquete cuesta packSize veces el costo de una unidad.
        costPrice: product.isMiscItem ? effectivePrice * 0.85 : unitCostOf(product) * unitsPerSale,
        productName: product.isMiscItem && item.productName
          ? item.productName
          : isPack ? `${product.name} (${product.packLabel || 'Paquete'} x${unitsPerSale})` : product.name,
        // Para el ticket: columna "Unidad" clara (kg/g/l/ml o "und") sin
        // depender de que el nombre del producto la mencione. isMiscItem
        // queda sin unidad — cada venta "Otros/Varios" es algo distinto.
        unit: product.isMiscItem ? null : (isPack ? 'paq' : (product.isBulk ? (product.bulkUnit ?? 'kg') : 'und')),
        productBarcode: isPack ? (product.packBarcode ?? product.barcode) : product.barcode,
        unitsPerSale,
        promotionId: item.promotionId,
        promoGroup: item.promoGroup,
        promoCount: item.promoGroup ? item.promoCount : undefined,
      };
    });

    const saleDiscountAmt = input.discountAmount ?? (subtotal * (input.discountPercent ?? 0)) / 100;

    // Cupón de descuento (opcional): validar antes de tocar la BD. Se re-valida
    // dentro de la transacción al canjearlo para evitar una carrera con otra
    // venta que use el mismo código al mismo tiempo.
    let coupon: Awaited<ReturnType<typeof couponsService.validate>> | null = null;
    if (input.couponCode) {
      if (!input.customerId) {
        throw new BusinessError('Para canjear un cupón la venta debe tener un cliente asignado.');
      }
      coupon = await couponsService.validate(input.couponCode, input.customerId);
    }
    const couponDiscountAmt = coupon ? (subtotal * Number(coupon.discountPercent)) / 100 : 0;

    // Puntos de fidelización (opcional): excluyente con el cupón — un solo
    // mecanismo de descuento por venta para no acumular impacto en margen.
    const pointsToRedeem = input.pointsToRedeem ?? 0;
    if (pointsToRedeem > 0 && coupon) {
      throw new BusinessError('No se puede canjear puntos y un cupón en la misma venta.');
    }
    const loyaltyConfig = await getSettingValues(['loyalty_points_per_sol', 'loyalty_point_value']);
    const pointsPerSol = Number(loyaltyConfig['loyalty_points_per_sol'] ?? 1);
    const pointValue = Number(loyaltyConfig['loyalty_point_value'] ?? 0.03);

    let pointsDiscountAmt = 0;
    if (pointsToRedeem > 0) {
      if (!input.customerId) {
        throw new BusinessError('Para canjear puntos la venta debe tener un cliente asignado.');
      }
      const customerForPoints = await prisma.customer.findUnique({ where: { id: input.customerId } });
      if (!customerForPoints || customerForPoints.loyaltyPoints < pointsToRedeem) {
        throw new BusinessError('El cliente no tiene suficientes puntos disponibles.');
      }
      pointsDiscountAmt = Math.min(pointsToRedeem * pointValue, subtotal - saleDiscountAmt);
    }

    const discountedSubtotal = subtotal - saleDiscountAmt - couponDiscountAmt - pointsDiscountAmt;

    // Régimen Simple: sin IGV separado — precio de venta es precio final
    const taxAmount = 0;
    const totalAmount = discountedSubtotal;
    const pointsEarned = input.customerId ? Math.floor(totalAmount * pointsPerSol) : 0;

    // Config para generar un cupón nuevo si esta venta supera el mínimo
    const couponConfig = await getSettingValues([
      'coupon_min_sale_amount', 'coupon_discount_percent', 'coupon_validity_days', 'card_commission_percent',
    ]);
    const couponMinSale = Number(couponConfig['coupon_min_sale_amount'] ?? 100);
    const couponRewardPercent = Number(couponConfig['coupon_discount_percent'] ?? 10);
    const couponValidityDays = Number(couponConfig['coupon_validity_days'] ?? 30);

    // Comisión de tarjeta: se calcula aquí con la tasa vigente (no se confía
    // en lo que mande el frontend) sobre la porción pagada con tarjeta, y va
    // aparte de totalAmount — es un recargo al cliente, no venta de productos.
    const commissionPercent = Number(couponConfig['card_commission_percent'] ?? 3.5) || 0;
    const paymentCommissions = input.payments.map((p) => (isCardMethod(p.method) ? cardCommission(p.amount, commissionPercent) : 0));
    const commissionAmount = paymentCommissions.reduce((sum, c) => sum + c, 0);

    // Verificar que los pagos cubren el total (excepto crédito)
    if (!input.isCredit) {
      const totalPaid = input.payments.reduce((sum, p) => sum + p.amount, 0);
      if (totalPaid < totalAmount - 0.01) {
        throw new BusinessError(
          `El monto pagado (S/ ${totalPaid.toFixed(2)}) es insuficiente para el total (S/ ${totalAmount.toFixed(2)}).`,
        );
      }
    }

    // El monto a crédito es solo la porción cuyo método de pago es CREDIT —
    // una venta puede ser parte al contado y parte fiada. paidAmount guarda
    // lo ya cobrado (todo lo no-crédito) y currentBalance del cliente solo
    // sube por la porción realmente fiada (no por el total de la venta).
    //
    // Todo en céntimos exactos y con paidAmount = total - fiado: así lo que
    // queda pendiente en la venta es EXACTAMENTE lo que subió la deuda del
    // cliente. Antes paidAmount sumaba lo entregado (con vuelto incluido) y
    // los floats sin redondear, y la deuda quedaba descuadrada por céntimos
    // (p. ej. -0.05 tras pagar "exacto").
    const toCents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
    const rawCredit = input.payments.filter((p) => p.method === 'CREDIT').reduce((sum, p) => sum + p.amount, 0);
    const creditPortion = toCents(Math.min(rawCredit, totalAmount));
    const nonCreditPaid = creditPortion > 0
      ? toCents(toCents(totalAmount) - creditPortion)
      : input.payments.filter((p) => p.method !== 'CREDIT').reduce((sum, p) => sum + p.amount, 0);

    // Sin cliente no hay a quién cargarle la deuda — una venta fiada
    // "anónima" dejaría el monto sin registrar en ninguna cuenta por cobrar.
    if ((input.isCredit || creditPortion > 0) && !input.customerId) {
      throw new BusinessError('Una venta fiada debe tener un cliente asignado — sin cliente no hay a quién cargarle la deuda.');
    }

    // Verificar crédito del cliente
    if (input.isCredit && input.customerId) {
      const customer = await prisma.customer.findUnique({ where: { id: input.customerId } });
      if (!customer) throw new NotFoundError('Cliente');
      const available = Number(customer.creditLimit) - Number(customer.currentBalance);
      // Margen de un centavo: totalAmount se acumula sumando floats (ver
      // "subtotal += itemSubtotal" arriba), así que un monto que en soles es
      // exactamente igual al disponible puede llegar aquí como
      // 20.000000000000004 y rechazar una venta que en realidad sí calza
      // (mismo criterio que la validación de pago suficiente, arriba).
      if (totalAmount > available + 0.01) {
        throw new BusinessError(
          `Límite de crédito insuficiente. Disponible: S/ ${available.toFixed(2)}, requerido: S/ ${totalAmount.toFixed(2)}.`,
        );
      }
    }

    // Procesar venta en transacción. El número de venta lo reparte un
    // contador atómico; si choca con uno existente se repite la transacción
    // con otro número (ver utils/sequence.ts).
    const sale = await withSaleNumber((saleNumber) => prisma.$transaction(async (tx) => {
      const newSale = await tx.sale.create({
        data: {
          saleNumber,
          cashSessionId: input.cashSessionId,
          cashierId: input.cashierId,
          createdById: input.cashierId,
          customerId: input.customerId,
          documentType: input.documentType ?? 'TICKET',
          subtotal: subtotal,
          discountAmount: saleDiscountAmt + couponDiscountAmt + pointsDiscountAmt,
          discountPercent: input.discountPercent ?? 0,
          taxAmount,
          totalAmount,
          commissionAmount,
          commissionPercent: commissionAmount > 0 ? commissionPercent : 0,
          amountTendered,
          changeAmount: Math.max(0, amountTendered - totalAmount),
          isCredit: input.isCredit ?? false,
          paidAmount: nonCreditPaid,
          pointsEarned,
          pointsRedeemed: pointsToRedeem,
          notes: input.notes,
          items: {
            create: saleItems,
          },
          payments: {
            create: input.payments.map((p, i) => ({
              method: p.method,
              amount: p.amount,
              commissionAmount: paymentCommissions[i],
              reference: p.reference,
              cardLast4: p.cardLast4,
            })),
          },
        },
        include: {
          items: { include: { product: { select: { id: true, name: true } } } },
          payments: true,
          customer: true,
          cashier: { select: { id: true, firstName: true, lastName: true } },
        },
      });

      // Uso de cada promo en esta venta (Ofertas muestra cuántas veces se usó).
      const applications = savingsByPromotion(saleItems);
      if (applications.length) {
        await tx.promotionApplication.createMany({ data: applications.map((a) => ({ ...a, saleId: newSale.id })) });
      }

      // Reducir stock y registrar movimientos (ver abajo).

      // Ajuste automático: lo que faltaba entra al inventario justo antes de la
      // venta (mismo kardex, mismo usuario), así el stock termina en 0 y no negativo.
      for (const [productId, shortage] of stockShortfall) {
        const product = products.find((p) => p.id === productId)!;
        // Se suma lo que falta con un incremento (no se escribe un valor
        // calculado antes, que pisaría otra venta simultánea).
        const raised = await tx.product.update({
          where: { id: productId },
          data: { currentStock: { increment: shortage } },
          select: { currentStock: true },
        });
        const before = Number(raised.currentStock) - shortage;
        await tx.inventoryMovement.create({
          data: {
            productId,
            type: 'ADJUSTMENT_IN',
            quantity: shortage,
            quantityBefore: before,
            quantityAfter: before + shortage,
            unitCost: unitCostOf(product),
            referenceType: 'SALE_AUTO_ADJUST',
            referenceId: newSale.id,
            notes: `Ajuste automático por venta sin stock registrado (${newSale.saleNumber})`,
            userId: input.cashierId,
          },
        });
      }

      // Orden fijo por producto: dos ventas que tocan los mismos productos
      // los bloquean en el mismo orden y no se traban entre sí.
      const stockLines = [...saleItems].sort((a, b) => a.productId.localeCompare(b.productId));
      for (const item of stockLines) {
        const product = products.find((p) => p.id === item.productId)!;
        if (product.isMiscItem) continue; // no maneja stock

        // Resta dentro de la misma consulta: si el POS de otra caja o un pedido
        // web descuentan el mismo producto a la vez, ninguno se pierde (antes
        // se escribía un valor calculado antes y uno de los dos se perdía).
        const unitsOut = Number(item.quantity) * item.unitsPerSale;
        const updated = await tx.product.update({
          where: { id: item.productId },
          data: { currentStock: { decrement: unitsOut } },
          select: { currentStock: true },
        });
        const newStock = Number(updated.currentStock);
        const stockBefore = newStock + unitsOut;

        // Lo vendido sale primero del lote que vence antes (FEFO).
        if (product.trackExpiry) {
          await inventoryAlertsService.consumeBatchesFefo(tx, item.productId, unitsOut, 'SALE', {
            referenceType: 'SALE', referenceId: newSale.id, userId: input.cashierId,
          });
        }

        await tx.inventoryMovement.create({
          data: {
            productId: item.productId,
            type: 'SALE_OUT',
            quantity: -unitsOut,
            quantityBefore: stockBefore,
            quantityAfter: newStock,
            unitCost: unitCostOf(product),
            referenceType: 'SALE',
            referenceId: newSale.id,
            userId: input.cashierId,
          },
        });

        // Actualizar alerta de stock (non-blocking — no debe interrumpir la venta)
        try {
          const alertType = newStock < 0 ? 'NEGATIVE_STOCK' : newStock === 0 ? 'OUT_OF_STOCK' : newStock <= Number(product.minStock) ? 'LOW_STOCK' : null;
          if (alertType) {
            const existing = await tx.stockAlert.findFirst({
              where: { productId: item.productId, alertType },
            });
            if (existing) {
              await tx.stockAlert.update({
                where: { id: existing.id },
                data: { isActive: true, resolvedAt: null },
              });
            } else {
              await tx.stockAlert.create({
                data: { productId: item.productId, alertType, threshold: Math.round(Number(product.minStock)), isActive: true },
              });
            }
          }
        } catch (alertErr) {
          logger.warn({ err: alertErr, productId: item.productId }, 'Stock alert update failed (non-critical)');
        }
      }

      // Actualizar saldo de crédito y puntos de fidelización del cliente en
      // una sola operación. Si se canjean puntos, el where con `gte` evita
      // una carrera con otra venta que gaste los mismos puntos a la vez.
      if (input.customerId) {
        const customerUpdateData: Prisma.CustomerUpdateInput = {};
        if (creditPortion > 0) customerUpdateData.currentBalance = { increment: creditPortion };
        const pointsDelta = pointsEarned - pointsToRedeem;
        if (pointsDelta !== 0) customerUpdateData.loyaltyPoints = { increment: pointsDelta };

        if (pointsToRedeem > 0) {
          const result = await tx.customer.updateMany({
            where: { id: input.customerId, loyaltyPoints: { gte: pointsToRedeem } },
            data: customerUpdateData,
          });
          if (result.count !== 1) {
            throw new BusinessError('El cliente ya no tiene suficientes puntos disponibles. Intente sin canjear puntos.');
          }
        } else if (Object.keys(customerUpdateData).length > 0) {
          await tx.customer.update({ where: { id: input.customerId }, data: customerUpdateData });
        }
      }

      // Canjear el cupón — condicionado a que siga ACTIVE para evitar que dos
      // ventas concurrentes lo usen dos veces (carrera).
      if (coupon) {
        const redeemed = await tx.coupon.updateMany({
          where: { id: coupon.id, status: 'ACTIVE' },
          data: { status: 'REDEEMED', redeemedSaleId: newSale.id, redeemedAt: new Date() },
        });
        if (redeemed.count !== 1) {
          throw new BusinessError('El cupón acaba de ser canjeado en otra venta. Intente sin el cupón.');
        }
      }

      // Generar un cupón nuevo si esta venta (con cliente asignado) supera el
      // monto mínimo configurado — se imprime en el ticket para su próxima compra.
      let generatedCoupon = null;
      if (input.customerId && totalAmount >= couponMinSale && couponRewardPercent > 0) {
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + couponValidityDays);
        generatedCoupon = await tx.coupon.create({
          data: {
            code: await couponsService.generateUniqueCode(),
            discountPercent: couponRewardPercent,
            customerId: input.customerId,
            sourceSaleId: newSale.id,
            expiresAt,
          },
        });
      }

      // Envases retornables — pasivo aparte de la venta (no es ingreso), pero
      // registrado en el mismo momento y ligado a esta venta y a este cliente
      // para saber después a quién devolverle el dinero (o sólo recibir el
      // envase de vuelta si nunca se cobró nada).
      for (const bd of input.bottleDeposits ?? []) {
        const product = products.find((p) => p.id === bd.productId)!;
        const amount = bd.paid ? bd.quantity * Number(product.bottleDeposit) : 0;

        await tx.bottleDepositMovement.create({
          data: {
            productId: bd.productId, type: 'CHARGED', quantity: bd.quantity, amount,
            method: 'CASH', cashSessionId: input.cashSessionId, userId: input.cashierId,
            customerId: input.customerId, debtorLabel: bd.debtorLabel?.trim() || undefined, saleId: newSale.id,
            notes: bd.paid ? undefined : 'Envase prestado sin cobrar garantía',
          },
        });

        if (amount > 0) {
          await tx.cashMovement.create({
            data: {
              cashSessionId: input.cashSessionId, type: 'DEPOSIT', amount,
              reason: `Garantía de envase — ${product.name} x${bd.quantity}`,
            },
          });
        }
      }

      return { ...newSale, generatedCoupon };
    }));

    logger.info({ saleId: sale.id, total: totalAmount, cashierId: input.cashierId }, 'Sale completed');
    await redis.del('reports:dashboard').catch(() => {});
    // Notificar en tiempo real: venta creada
    emitEvent('erp:sale-created', { cashSessionId: input.cashSessionId });
    return sale;
  }

  async getById(id: string) {
    const sale = await prisma.sale.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            product: { select: { id: true, name: true, barcode: true, imageUrl: true } },
            promotion: { select: { id: true, name: true } },
          },
        },
        payments: true,
        customer: true,
        cashier: { select: { id: true, firstName: true, lastName: true } },
        returns: { include: { items: true } },
        cashSession: { include: { cashRegister: true } },
        documentSeries: true,
        couponGenerated: true,
        couponRedeemed: true,
      },
    });

    if (!sale) throw new NotFoundError('Venta');
    return sale;
  }

  async list(query: ListSalesQuery) {
    const { page, limit, sortBy, sortOrder } = query;
    const skip = (page - 1) * limit;
    const where = buildSalesWhere(query);

    const [sales, total] = await prisma.$transaction([
      prisma.sale.findMany({
        where,
        include: {
          cashier: { select: { firstName: true, lastName: true } },
          customer: { select: { firstName: true, lastName: true, businessName: true } },
          payments: { select: { method: true, amount: true } },
          _count: { select: { items: true } },
        },
        orderBy: buildSalesOrderBy(sortBy, sortOrder),
        skip,
        take: limit,
      }),
      prisma.sale.count({ where }),
    ]);

    return {
      data: sales,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // Mismos filtros que list(), pero sin paginar — para exportar a Excel el
  // total de ventas que calzan con los filtros, no solo la página visible.
  async exportList(query: Omit<ListSalesQuery, 'page' | 'limit'>) {
    const where = buildSalesWhere(query);

    return prisma.sale.findMany({
      where,
      include: {
        cashier: { select: { firstName: true, lastName: true } },
        customer: { select: { firstName: true, lastName: true, businessName: true } },
        payments: { select: { method: true, amount: true } },
        _count: { select: { items: true } },
      },
      orderBy: buildSalesOrderBy(query.sortBy, query.sortOrder),
    });
  }

  // KPIs resumidos para la barra de indicadores del listado — usa los mismos
  // filtros que list()/exportList() para que "lo que ves es lo que resume".
  async summary(query: Omit<ListSalesQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>) {
    const where = buildSalesWhere(query);
    const completedWhere: Prisma.SaleWhereInput = { ...where, status: { in: ['COMPLETED', 'PARTIALLY_RETURNED'] } };

    const [agg, byPaymentMethod, byStatus, creditAgg] = await Promise.all([
      prisma.sale.aggregate({
        where: completedWhere,
        _sum: { totalAmount: true, discountAmount: true },
        _count: { _all: true },
        _avg: { totalAmount: true },
      }),
      prisma.salePayment.groupBy({
        by: ['method'],
        where: { sale: completedWhere },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      prisma.sale.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
      }),
      prisma.sale.aggregate({
        where: { ...completedWhere, isCredit: true },
        _sum: { totalAmount: true },
        _count: { _all: true },
      }),
    ]);

    return {
      total: Number(agg._sum.totalAmount ?? 0),
      count: agg._count._all,
      average: Number(agg._avg.totalAmount ?? 0),
      discounts: Number(agg._sum.discountAmount ?? 0),
      creditTotal: Number(creditAgg._sum.totalAmount ?? 0),
      creditCount: creditAgg._count._all,
      byPaymentMethod: byPaymentMethod.map((p) => ({
        method: p.method,
        total: Number(p._sum.amount ?? 0),
        count: p._count._all,
      })),
      byStatus: byStatus.map((s) => ({ status: s.status, count: s._count._all })),
    };
  }

  async void(id: string, reason: string, voidedById: string) {
    const sale = await prisma.sale.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!sale) throw new NotFoundError('Venta');
    if (sale.status === 'CANCELLED') throw new BusinessError('La venta ya fue anulada.');
    if (sale.status === 'RETURNED') throw new BusinessError('La venta ya fue devuelta completamente.');

    const hoursSince = (Date.now() - sale.createdAt.getTime()) / (1000 * 60 * 60);
    if (hoursSince > 24) {
      throw new BusinessError('Solo se pueden anular ventas del mismo día (dentro de 24 horas).');
    }

    let voidedWebOrder: { orderNumber: string; status: string; paymentStatus: string } | null = null;
    await prisma.$transaction(async (tx) => {
      await tx.sale.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          voidedAt: new Date(),
          voidedById,
          voidReason: reason,
        },
      });

      // Reintegrar stock
      for (const item of sale.items) {
        const product = await tx.product.findUnique({ where: { id: item.productId } });
        if (!product) continue;

        const unitsBack = Number(item.quantity) * item.unitsPerSale;
        const restored = await tx.product.update({
          where: { id: item.productId },
          data: { currentStock: { increment: unitsBack } },
          select: { currentStock: true },
        });
        const newStock = Number(restored.currentStock);
        const stockBefore = newStock - unitsBack;
        if (product.trackExpiry) {
          await inventoryAlertsService.restoreBatchesOnVoid(
            tx, item.productId, unitsBack, { type: 'SALE', referenceId: id }, 'SALE_VOID',
            { referenceType: 'SALE', referenceId: id, userId: voidedById, notes: `Anulación de venta ${sale.saleNumber}` },
          );
        }

        await tx.inventoryMovement.create({
          data: {
            productId: item.productId,
            type: 'RETURN_IN',
            quantity: unitsBack,
            quantityBefore: stockBefore,
            quantityAfter: newStock,
            unitCost: product.costPrice,
            referenceType: 'SALE_VOID',
            referenceId: id,
            userId: voidedById,
            notes: `Anulación de venta ${sale.saleNumber}`,
          },
        });
      }

      // Revertir crédito si aplica
      // Solo lo que aún se debía de esta venta: la parte pagada al contado
      // nunca subió la deuda y los abonos ya la bajaron (antes se restaba
      // el total y el saldo del cliente quedaba en negativo).
      const creditOutstanding = Math.round((Number(sale.totalAmount) - Number(sale.paidAmount)) * 100) / 100;
      if (sale.isCredit && sale.customerId && creditOutstanding > 0) {
        await tx.customer.update({
          where: { id: sale.customerId },
          data: { currentBalance: { decrement: creditOutstanding } },
        });
      }

      // Venta de un pedido web: el pedido NO se anula (pudo ser un error de
      // caja), pero se suelta de esta venta y vuelve a "Confirmado" para
      // poder "Generar venta" otra vez (dueño, 2026-11-21). Los puntos que
      // esa venta dio y canjeó se devuelven, porque la nueva venta los
      // vuelve a aplicar (si no, se cobrarían/darían dos veces).
      const webOrder = await tx.storeOrder.findFirst({ where: { saleId: id } });
      if (webOrder) {
        const keepStatus = webOrder.status === 'DELIVERED' || webOrder.status === 'CANCELLED' || webOrder.deliveryStatus != null;
        await tx.storeOrder.update({
          where: { id: webOrder.id },
          data: { saleId: null, ...(keepStatus ? {} : { status: 'CONFIRMED' }) },
        });
        if (sale.customerId && (webOrder.pointsRedeemed > 0 || sale.pointsEarned > 0)) {
          const customer = await tx.customer.findUnique({ where: { id: sale.customerId }, select: { loyaltyPoints: true } });
          if (customer) {
            const balance = Math.max(0, customer.loyaltyPoints + webOrder.pointsRedeemed - sale.pointsEarned);
            await tx.customer.update({ where: { id: sale.customerId }, data: { loyaltyPoints: balance } });
          }
        }
        voidedWebOrder = { orderNumber: webOrder.orderNumber, status: keepStatus ? webOrder.status : 'CONFIRMED', paymentStatus: webOrder.paymentStatus };
      }
    });

    if (voidedWebOrder) {
      const w = voidedWebOrder as { orderNumber: string; status: string; paymentStatus: string };
      emitEvent(`store:order-updated:${w.orderNumber}`, { status: w.status, paymentStatus: w.paymentStatus });
    }

    // Invalidar caché del dashboard
    await redis.del('reports:dashboard').catch(() => {});
  }

  async processReturn(saleId: string, input: ReturnSaleInput, processedById: string) {
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      include: { items: true, returns: { include: { items: true } } },
    });

    if (!sale) throw new NotFoundError('Venta');
    if (sale.status === 'CANCELLED') throw new BusinessError('No se puede devolver una venta anulada.');

    // Calcular cantidades ya devueltas
    const returnedQty: Record<string, number> = {};
    for (const ret of sale.returns) {
      for (const retItem of ret.items) {
        returnedQty[retItem.saleItemId] = (returnedQty[retItem.saleItemId] ?? 0) + Number(retItem.quantity);
      }
    }

    let totalRefund = 0;
    const returnItems: { saleItemId: string; quantity: number; refundAmount: number; productId: string; unitsPerSale: number }[] = [];

    for (const retInput of input.items) {
      const saleItem = sale.items.find((i) => i.id === retInput.saleItemId);
      if (!saleItem) throw new NotFoundError(`Ítem de venta ${retInput.saleItemId}`);

      const alreadyReturned = returnedQty[retInput.saleItemId] ?? 0;
      const available = Number(saleItem.quantity) - alreadyReturned;

      if (retInput.quantity > available) {
        throw new BusinessError(
          `Solo puede devolver ${available} unidades del producto "${saleItem.productName}".`,
        );
      }

      const refundAmount = (Number(saleItem.unitPrice) * retInput.quantity);
      totalRefund += refundAmount;

      returnItems.push({
        saleItemId: retInput.saleItemId,
        quantity: retInput.quantity,
        refundAmount,
        productId: saleItem.productId,
        unitsPerSale: saleItem.unitsPerSale,
      });
    }

    const saleReturn = await prisma.$transaction(async (tx) => {
      const ret = await tx.saleReturn.create({
        data: {
          saleId,
          reason: input.reason,
          totalAmount: totalRefund,
          refundMethod: input.refundMethod,
          notes: input.notes,
          items: {
            create: returnItems.map(({ productId: _p, unitsPerSale: _u, ...item }) => item),
          },
        },
        include: { items: true },
      });

      // Reintegrar stock
      for (const retItem of returnItems) {
        const product = await tx.product.findUnique({ where: { id: retItem.productId } });
        if (!product) continue;

        const stockBefore = Number(product.currentStock);
        // Devolver 1 paquete devuelve packSize unidades al stock.
        const unitsBack = retItem.quantity * retItem.unitsPerSale;
        await tx.product.update({
          where: { id: retItem.productId },
          data: { currentStock: { increment: unitsBack } },
        });

        await tx.inventoryMovement.create({
          data: {
            productId: retItem.productId,
            type: 'RETURN_IN',
            quantity: unitsBack,
            quantityBefore: stockBefore,
            quantityAfter: stockBefore + unitsBack,
            unitCost: product.costPrice,
            referenceType: 'RETURN',
            referenceId: ret.id,
            userId: processedById,
          },
        });
      }

      // Actualizar estado de venta
      const totalOriginal = Number(sale.totalAmount);
      const totalReturnedBefore = sale.returns.reduce((s, r) => s + Number(r.totalAmount), 0);
      const totalReturnedNow = totalReturnedBefore + totalRefund;

      if (totalReturnedNow >= totalOriginal - 0.01) {
        await tx.sale.update({ where: { id: saleId }, data: { status: 'RETURNED' } });
      } else {
        await tx.sale.update({ where: { id: saleId }, data: { status: 'PARTIALLY_RETURNED' } });
      }

      return ret;
    });

    return saleReturn;
  }

  // Lista de cajeros con al menos una venta registrada — para poblar el filtro
  // sin exponer el listado completo de usuarios (esa ruta es solo admin).
  async listCashiers() {
    return prisma.user.findMany({
      where: { salesAsCashier: { some: {} } },
      select: { id: true, firstName: true, lastName: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
  }
}

export const salesService = new SalesService();
