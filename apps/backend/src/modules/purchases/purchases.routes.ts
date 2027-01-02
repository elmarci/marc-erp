import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { purchasesService, SUPPLIER_DOC_TYPES } from './purchases.service';
import { supplierReturnsService, SUPPLIER_RETURN_REASONS } from './supplier-returns.service';
import { matchInvoice } from './invoice-match.service';
import { photoReadingEnabled, readInvoicePhotos } from './invoice-photo.service';
import { ValidationError } from '../../utils/errors';
import { inventoryAlertsService } from '../inventory/inventory-alerts.service';
import { authenticate, authorizeMinRole } from '../../middleware/auth';
import { sendExcel } from '../../utils/excel';
import { limaDateFromParam, limaDateToParam } from '../../utils/timezone';

const router = Router();
router.use(authenticate);

const STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Borrador', PENDING_APPROVAL: 'Pedida', APPROVED: 'Pedida',
  SENT: 'Pedida', PARTIALLY_RECEIVED: 'Recibida en parte', RECEIVED: 'Recibida', CANCELLED: 'Anulada',
};

// Comprobante del proveedor (tipo, serie, número, fecha de emisión).
const docSchema = z.object({
  docType: z.enum(SUPPLIER_DOC_TYPES).nullable().optional(),
  docSeries: z.string().max(10).nullable().optional(),
  docNumber: z.string().max(20).nullable().optional(),
  docIssueDate: z.coerce.date().nullable().optional(),
  supplierTaxId: z.string().max(11).nullable().optional(),
  consigneeId: z.string().uuid().nullable().optional(),
}).optional();

const listFiltersSchema = z.object({
  status: z.string().optional(),
  supplierId: z.string().uuid().optional(),
  payerId: z.string().uuid().optional(),
  paymentStatus: z.enum(['PAID', 'PARTIAL', 'CREDIT']).optional(),
  search: z.string().optional(),
  dateFrom: limaDateFromParam,
  dateTo: limaDateToParam,
  dueFrom: limaDateFromParam,
  dueTo: limaDateToParam,
  amountMin: z.coerce.number().min(0).optional(),
  amountMax: z.coerce.number().min(0).optional(),
  onlyPending: z.coerce.boolean().optional(),
  // 'none' = compras sin consignatario.
  consigneeId: z.union([z.literal('none'), z.string().uuid()]).optional(),
  methodUsed: z.enum(['CASH', 'YAPE', 'PLIN', 'TRANSFER', 'DEBIT_CARD', 'CREDIT_CARD', 'OTHER', 'CREDITO_PAGADOR', 'MIXTO', 'SIN_PAGO']).optional(),
});

const paymentLegSchema = z.object({
  amount: z.coerce.number().positive(),
  method: z.enum(['CASH', 'YAPE', 'PLIN', 'TRANSFER', 'DEBIT_CARD', 'CREDIT_CARD', 'OTHER']),
  // Solo tiene efecto con method === 'CASH': ata el retiro a esa sesión de
  // caja (caja del día) en vez de Caja General.
  cashSessionId: z.string().uuid().optional(),
});

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const filters = listFiltersSchema.extend({
      page: z.coerce.number().min(1).default(1),
      limit: z.coerce.number().min(1).max(100).default(20),
      sortBy: z.enum(['createdAt', 'totalAmount', 'orderNumber']).optional(),
      sortOrder: z.enum(['asc', 'desc']).optional(),
    }).parse(req.query);
    const result = await purchasesService.listOrders(filters);
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
});

// Saldo consolidado: Caja Efectivo/Yape/Plin + total por pagar a
// proveedores + total por pagar a pagadores. Antes de "/:id".
router.get('/dashboard', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.getDashboard();
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

router.get('/settlements', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { supplierId, dateFrom, dateTo } = z.object({
      supplierId: z.string().uuid(),
      dateFrom: limaDateFromParam,
      dateTo: limaDateToParam,
    }).parse(req.query);
    const result = await purchasesService.getSupplierSettlement({ supplierId, dateFrom, dateTo });
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

router.get('/export', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const filters = listFiltersSchema.parse(req.query);
    const orders = await purchasesService.exportOrders(filters);

    await sendExcel(res, 'compras.xlsx', 'Órdenes de Compra', [
      { header: 'N° Orden', key: 'orderNumber', width: 14 },
      { header: 'Proveedor', key: 'supplier', width: 28 },
      { header: 'Estado', key: 'status', width: 16 },
      { header: 'Fecha creación', key: 'createdAt', width: 18 },
      { header: 'Fecha esperada', key: 'expectedDate', width: 16 },
      { header: 'Fecha recibida', key: 'receivedDate', width: 16 },
      { header: 'Ítems', key: 'items', width: 8 },
      { header: 'Subtotal', key: 'subtotal', width: 12 },
      { header: 'IGV', key: 'taxAmount', width: 10 },
      { header: 'IGV incluido', key: 'igvIncluded', width: 12 },
      { header: 'Percepción', key: 'perceptionAmount', width: 12 },
      { header: 'Total', key: 'totalAmount', width: 12 },
      { header: 'Factura proveedor', key: 'supplierInvoice', width: 18 },
      { header: 'Consignatario', key: 'consignee', width: 30 },
      { header: 'DNI consignatario', key: 'consigneeDoc', width: 16 },
      { header: 'Registrado por', key: 'user', width: 20 },
    ], orders.map((o) => ({
      orderNumber: o.orderNumber,
      supplier: o.supplier.businessName,
      status: STATUS_LABELS[o.status] ?? o.status,
      createdAt: o.createdAt.toLocaleString('es-PE', { timeZone: 'America/Lima' }),
      expectedDate: o.expectedDate ? o.expectedDate.toLocaleDateString('es-PE', { timeZone: 'America/Lima' }) : '',
      receivedDate: o.receivedDate ? o.receivedDate.toLocaleDateString('es-PE', { timeZone: 'America/Lima' }) : '',
      items: o._count.items,
      subtotal: Number(o.subtotal),
      taxAmount: Number(o.taxAmount),
      igvIncluded: Number(o.taxAmount) > 0 ? (o.igvIncluded ? 'Sí' : 'No, sumado') : '',
      perceptionAmount: Number(o.perceptionAmount),
      totalAmount: Number(o.totalAmount),
      supplierInvoice: o.supplierInvoice ?? '',
      consignee: o.consignee?.name ?? '',
      consigneeDoc: o.consignee?.documentNumber ?? '',
      user: `${o.user.firstName} ${o.user.lastName}`,
    })));
  } catch (err) { next(err); }
});

// Cuentas por pagar — debe ir antes de "/:id" para no ser tapada por esa ruta.
router.get('/payable', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { supplierId, page, limit } = z.object({
      supplierId: z.string().uuid().optional(),
      page: z.coerce.number().min(1).default(1),
      limit: z.coerce.number().min(1).max(100).default(20),
    }).parse(req.query);
    const result = await purchasesService.listPayable({ supplierId, page, limit });
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
});

// Total real adeudado por proveedor (agrupado) — base de la vista nueva de
// Cuentas por Pagar. También antes de "/:id".
router.get('/payable-summary', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.getPayableSummary();
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

const payAmountSchema = z.object({
  legs: z.array(paymentLegSchema).min(1),
  reference: z.string().optional(),
  notes: z.string().optional(),
});

router.get('/suppliers/:supplierId/statement', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.getSupplierStatement(req.params.supplierId);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

router.get('/suppliers/:supplierId/last-purchase', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.getLastPurchase(req.params.supplierId);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// Foto de la boleta → proveedor, productos y montos para revisar. No guarda nada.
const MAX_PHOTOS = 4;
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: MAX_PHOTOS },
  fileFilter: (_req, file, cb) => {
    if (!/^image\/(png|jpe?g|webp)$/.test(file.mimetype)) { cb(new ValidationError('La foto debe ser JPG, PNG o WEBP.')); return; }
    cb(null, true);
  },
}).array('photos', MAX_PHOTOS);
// Cada lectura cuesta: tope por usuario para que un error no gaste de más.
const photoLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => req.user!.sub,
  message: { success: false, error: { code: 'RATE_LIMIT', message: 'Se leyeron muchas boletas en la última hora. Espera un poco o registra a mano.' } },
});

router.get('/invoice-photo', authorizeMinRole('WAREHOUSE'), (_req: Request, res: Response) => {
  res.json({ success: true, data: { enabled: photoReadingEnabled() } });
});

router.post('/invoice-photo', authorizeMinRole('WAREHOUSE'), photoLimiter, (req: Request, res: Response, next: NextFunction) => {
  photoUpload(req, res, (err: unknown) => {
    if (!err) { next(); return; }
    next(err instanceof multer.MulterError
      ? new ValidationError(err.code === 'LIMIT_FILE_SIZE' ? 'La foto pesa más de 12 MB.' : `Sube como máximo ${MAX_PHOTOS} fotos por boleta.`) : err);
  });
}, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) throw new ValidationError('Falta la foto de la boleta.');
    res.json({ success: true, data: await readInvoicePhotos(files.map((f) => f.buffer)) });
  } catch (err) { next(err); }
});

// Factura electrónica (XML) ya leída en el navegador: reconoce al proveedor
// por RUC y cada línea contra el catálogo. No guarda nada.
router.post('/match-invoice', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      supplierId: z.string().uuid().optional(),
      ruc: z.string().max(15).nullable().optional(),
      docSeries: z.string().max(10).nullable().optional(),
      docNumber: z.string().max(20).nullable().optional(),
      lines: z.array(z.object({
        sku: z.string().max(200).nullable().optional(),
        barcode: z.string().max(200).nullable().optional(),
        description: z.string().max(1000),
      })).min(1).max(500),
    }).parse(req.body);
    res.json({ success: true, data: await matchInvoice(data) });
  } catch (err) { next(err); }
});

router.post('/suppliers/:supplierId/pay', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { legs, reference, notes } = payAmountSchema.parse(req.body);
    const result = await purchasesService.payToSupplier(req.params.supplierId, req.user!.sub, legs, reference, notes);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// Revierte un pago a proveedor ya registrado (ej. lote pagado por error, monto
// mal tipeado) — devuelve el dinero, recalcula el saldo de cada OC afectada y
// marca el lote/las filas como revertidas sin borrar el historial.
router.post('/payment-batches/:batchId/revert', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = z.object({ reason: z.string().min(3, 'Indica el motivo de la reversión.') }).parse(req.body);
    const result = await purchasesService.revertSupplierPaymentBatch(req.params.batchId, req.user!.sub, reason);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// Consignatarios: a nombre de quién sale el comprobante. Antes de "/:id".
router.get('/consignees', authorizeMinRole('WAREHOUSE'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await purchasesService.listConsignees() });
  } catch (err) { next(err); }
});

// Pagadores (terceros que ponen el dinero de su bolsillo) — también antes de "/:id".
router.get('/payers', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.listPayers();
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

router.post('/payers', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      name: z.string().min(1),
      phone: z.string().optional().nullable(),
      notes: z.string().optional().nullable(),
      creditLimit: z.coerce.number().min(0).optional(),
    }).parse(req.body);
    const payer = await purchasesService.createPayer(data);
    res.status(201).json({ success: true, data: payer });
  } catch (err) { next(err); }
});

router.patch('/payers/:payerId', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      name: z.string().min(1).optional(),
      phone: z.string().optional().nullable(),
      notes: z.string().optional().nullable(),
      isActive: z.boolean().optional(),
      creditLimit: z.coerce.number().min(0).optional(),
    }).parse(req.body);
    const payer = await purchasesService.updatePayer(req.params.payerId, data);
    res.json({ success: true, data: payer });
  } catch (err) { next(err); }
});

router.get('/payers/:payerId/statement', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.getPayerStatement(req.params.payerId);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

router.post('/payers/:payerId/pay', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { legs, reference, notes } = payAmountSchema.parse(req.body);
    const result = await purchasesService.payToPayer(req.params.payerId, req.user!.sub, legs, reference, notes);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

// Revierte una reposición a pagador ya registrada (ej. se le repuso al
// pagador equivocado, monto mal tipeado) — devuelve el dinero, vuelve a subir
// la deuda de la empresa hacia ese pagador y marca el lote/las filas como
// revertidas sin borrar el historial.
router.post('/payer-repayment-batches/:batchId/revert', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = z.object({ reason: z.string().min(3, 'Indica el motivo de la reversión.') }).parse(req.body);
    const result = await purchasesService.revertPayerRepaymentBatch(req.params.batchId, req.user!.sub, reason);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

/* ─── Devoluciones al proveedor ─────────────────────────────────────────── */

router.get('/returns/reasons', (_req: Request, res: Response) => {
  res.json({ success: true, data: SUPPLIER_RETURN_REASONS });
});

router.get('/returns', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const filters = z.object({
      supplierId: z.string().uuid().optional(),
      dateFrom: limaDateFromParam,
      dateTo: limaDateToParam,
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
    }).parse(req.query);
    const result = await supplierReturnsService.list(filters);
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
});

router.post('/returns', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      purchaseOrderId: z.string().uuid(),
      settlement: z.enum(['CREDIT_NOTE', 'REFUND', 'REPLACEMENT']),
      reasonCode: z.string(),
      items: z.array(z.object({ productId: z.string().uuid(), quantity: z.coerce.number().positive() })).min(1),
      amount: z.coerce.number().min(0).optional(),
      refundAccount: z.enum(['CASH', 'YAPE', 'PLIN', 'CARD']).optional(),
      docSeries: z.string().max(10).nullable().optional(),
      docNumber: z.string().max(20).nullable().optional(),
      docIssueDate: z.coerce.date().nullable().optional(),
      notes: z.string().max(500).nullable().optional(),
    }).parse(req.body);
    const ret = await supplierReturnsService.create(req.user!.sub, data);
    res.status(201).json({ success: true, data: ret });
  } catch (err) { next(err); }
});

router.post('/returns/:returnId/void', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = z.object({ reason: z.string().trim().min(3, 'Escribe el motivo') }).parse(req.body);
    const ret = await supplierReturnsService.void(req.params.returnId, req.user!.sub, reason);
    res.json({ success: true, data: ret });
  } catch (err) { next(err); }
});

router.get('/:id/returnable', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await supplierReturnsService.getReturnable(req.params.id);
    res.json({ success: true, data });
  } catch (err) { next(err); }
});

router.patch('/:id/document', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const doc = docSchema.unwrap().parse(req.body);
    const order = await purchasesService.updateDocument(req.params.id, doc);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await purchasesService.getOrder(req.params.id);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

router.post('/', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      supplierId: z.string().uuid(),
      expectedDate: z.coerce.date().optional(),
      notes: z.string().optional(),
      supplierInvoice: z.string().optional(),
      doc: docSchema,
      includeTax: z.boolean().default(false),
      perceptionAmount: z.coerce.number().min(0).max(100000).optional(),
      items: z.array(z.object({
        productId: z.string().uuid(),
        orderedQty: z.coerce.number().positive(),
        unitCost: z.coerce.number().min(0),
      })).min(1),
    }).parse(req.body);

    const order = await purchasesService.createOrder(req.user!.sub, data as Parameters<typeof purchasesService.createOrder>[1]);
    res.status(201).json({ success: true, data: order });
  } catch (err) { next(err); }
});

router.post('/:id/approve', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await purchasesService.approveOrder(req.params.id, req.user!.sub);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

// Corrige cantidad y/o costo cotizado de una línea antes de recibir la
// mercadería (ej. error de tipeo) — sin anular y rehacer toda la orden.
router.patch('/:id/items/:itemId', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      orderedQty: z.coerce.number().positive().optional(),
      unitCost: z.coerce.number().min(0).optional(),
    }).refine((v) => v.orderedQty !== undefined || v.unitCost !== undefined, {
      message: 'Debe indicar orderedQty o unitCost.',
    }).parse(req.body);

    const order = await purchasesService.updateOrderItem(req.params.id, req.params.itemId, data);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

// Marca/desmarca una compra como OBSERVADA (discrepancia con el proveedor) —
// mientras esté marcada, queda fuera de los pagos "por monto" (FIFO).
router.patch('/:id/discrepancy', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { hasDiscrepancy, notes } = z.object({
      hasDiscrepancy: z.boolean(),
      notes: z.string().optional(),
    }).parse(req.body);
    const order = await purchasesService.setDiscrepancy(req.params.id, hasDiscrepancy, notes);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

router.post('/:id/cancel', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await purchasesService.cancelOrder(req.params.id);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

const paymentSchema = z.object({
  paid: z.boolean(),
  legs: z.array(paymentLegSchema).optional(),
}).optional();

router.post('/:id/receive', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { items, notes, payment, payerId, payerAmount, doc } = z.object({
      items: z.array(z.object({
        productId: z.string().uuid(),
        receivedQty: z.coerce.number().min(0),
        unitCost: z.coerce.number().min(0),
        isBonus: z.boolean().optional(),
        batchNumber: z.string().optional(),
        expiryDate: z.coerce.date().optional(),
      })).min(1),
      notes: z.string().optional(),
      payment: paymentSchema,
      payerId: z.string().uuid().optional(),
      payerAmount: z.coerce.number().positive().optional(),
      doc: docSchema,
    }).parse(req.body);

    // El comprobante suele llegar con la mercadería.
    if (doc && (doc.docSeries || doc.docNumber || doc.docType || doc.consigneeId)) {
      await purchasesService.updateDocument(req.params.id, doc);
    }
    const receipt = await purchasesService.receiveOrder(
      req.params.id, req.user!.sub, items as Parameters<typeof purchasesService.receiveOrder>[2], notes, payment,
      payerId, payerAmount,
    );
    // Avisa en el momento si algún producto de precio volátil quedó con
    // margen bajo con el costo recién pagado — sin tocar el precio de venta.
    const marginAlerts = await inventoryAlertsService.computeMarginAlerts({ productIds: items.map((i) => i.productId) });
    res.status(201).json({ success: true, data: receipt, marginAlerts });
  } catch (err) { next(err); }
});

router.post('/:id/pay', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { legs, reference, notes, payerId, payerAmount } = z.object({
      legs: z.array(paymentLegSchema).default([]),
      reference: z.string().optional(),
      notes: z.string().optional(),
      payerId: z.string().uuid().optional(),
      payerAmount: z.coerce.number().positive().optional(),
    }).parse(req.body);

    const order = await purchasesService.payOrder(req.params.id, req.user!.sub, legs, reference, notes, payerId, payerAmount);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

// "Registrar Compra" — mercadería que ya llegó con factura en mano: aplica
// todo de inmediato (CPP, bonificaciones, kardex) sin pasar por aprobación.
router.post('/direct', authorizeMinRole('WAREHOUSE'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = z.object({
      supplierId: z.string().uuid(),
      documentNumber: z.string().optional(),
      doc: docSchema,
      date: z.coerce.date().optional(),
      notes: z.string().optional(),
      includeTax: z.boolean().default(false),
      perceptionAmount: z.coerce.number().min(0).max(100000).optional(),
      items: z.array(z.object({
        productId: z.string().uuid(),
        quantity: z.coerce.number().positive(),
        unitCost: z.coerce.number().min(0),
        isBonus: z.boolean().optional(),
        batchNumber: z.string().optional(),
        expiryDate: z.coerce.date().optional(),
        // Lo que se recuerda de este proveedor para la próxima compra.
        listUnitCost: z.coerce.number().positive().optional(),
        supplierSku: z.string().trim().max(60).optional(),
        unitsPerPack: z.coerce.number().int().min(2).max(100000).optional(),
      })).min(1),
      payment: paymentSchema,
      // Si un pagador financió toda o parte de esta compra — ver Payer en el
      // schema. payerAmount puede combinarse con `payment` (pago mixto): lo
      // que no cubre el pagador se completa al contado o queda a crédito.
      payerId: z.string().uuid().optional(),
      payerAmount: z.coerce.number().positive().optional(),
    }).parse(req.body);

    const order = await purchasesService.createDirectPurchase(req.user!.sub, data);
    const marginAlerts = await inventoryAlertsService.computeMarginAlerts({ productIds: data.items.map((i) => i.productId) });
    res.status(201).json({ success: true, data: order, marginAlerts });
  } catch (err) { next(err); }
});

router.get('/:id/void-check', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await purchasesService.checkVoidWarnings(req.params.id);
    res.json({ success: true, data: result });
  } catch (err) { next(err); }
});

router.post('/:id/void', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = z.object({ reason: z.string().min(3, 'Indica el motivo de la anulación.') }).parse(req.body);
    const order = await purchasesService.voidPurchase(req.params.id, req.user!.sub, reason);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

// Corrige una compra que se registró pagada (efectivo/Yape/etc.) cuando en
// realidad quedó a crédito — sin tocar stock ni costo.
router.post('/:id/revert-payment', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = z.object({ reason: z.string().min(3, 'Indica el motivo de la corrección.') }).parse(req.body);
    const order = await purchasesService.revertPurchasePayment(req.params.id, req.user!.sub, reason);
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

// Corrige una línea ya recibida: producto, costo unitario y/o bonificación,
// sin anular el resto de la orden.
router.post('/:id/correct-item', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { productId, toProductId, quantity, unitCost, isBonus, reason } = z.object({
      productId: z.string().uuid(),
      toProductId: z.string().uuid().optional(),
      quantity: z.coerce.number().positive().optional(),
      unitCost: z.coerce.number().min(0).optional(),
      isBonus: z.boolean().optional(),
      reason: z.string().min(3, 'Indica el motivo de la corrección.'),
    }).refine((v) => v.toProductId !== undefined || v.quantity !== undefined || v.unitCost !== undefined || v.isBonus !== undefined, {
      message: 'Cambia al menos el producto, la cantidad, el costo unitario o si es bonificación.',
    }).parse(req.body);
    const order = await purchasesService.correctReceivedLine(req.params.id, req.user!.sub, productId, reason, { toProductId, quantity, unitCost, isBonus });
    res.json({ success: true, data: order });
  } catch (err) { next(err); }
});

export default router;
