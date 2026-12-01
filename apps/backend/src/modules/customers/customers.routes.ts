import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../../database/client';
import { authenticate } from '../../middleware/auth';
import { Prisma } from '@prisma/client';
import { sendExcel } from '../../utils/excel';
import debtRouter from './debt.routes';

const router = Router();

router.use(authenticate);

// Fiados: estado de cuenta, cobros, anulación y lista de por cobrar (va antes
// de '/:id' para que '/receivables' no se tome como un id).
router.use(debtRouter);

const CUSTOMER_TYPE_LABELS: Record<string, string> = {
  REGULAR: 'Regular', WHOLESALE: 'Mayorista', VIP: 'VIP', CREDIT: 'Crédito',
};

router.get('/export', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { search, type } = req.query as Record<string, string>;
    const where: Prisma.CustomerWhereInput = {
      deletedAt: null,
      ...(type ? { type: type as never } : {}),
      ...(search ? {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search } },
          { taxId: { contains: search } },
        ],
      } : {}),
    };

    const customers = await prisma.customer.findMany({ where, orderBy: { firstName: 'asc' } });

    await sendExcel(res, 'clientes.xlsx', 'Clientes', [
      { header: 'Nombre', key: 'firstName', width: 20 },
      { header: 'Apellido', key: 'lastName', width: 20 },
      { header: 'Empresa', key: 'businessName', width: 25 },
      { header: 'Tipo', key: 'type', width: 12 },
      { header: 'Documento', key: 'taxId', width: 15 },
      { header: 'Teléfono', key: 'phone', width: 14 },
      { header: 'Email', key: 'email', width: 25 },
      { header: 'Dirección', key: 'address', width: 30 },
      { header: 'Límite de crédito', key: 'creditLimit', width: 16 },
      { header: 'Saldo deuda', key: 'currentBalance', width: 14 },
      { header: 'Puntos', key: 'loyaltyPoints', width: 10 },
      { header: 'Estado', key: 'status', width: 10 },
      { header: 'Fecha registro', key: 'createdAt', width: 18 },
    ], customers.map((c) => ({
      firstName: c.firstName,
      lastName: c.lastName ?? '',
      businessName: c.businessName ?? '',
      type: CUSTOMER_TYPE_LABELS[c.type] ?? c.type,
      taxId: c.taxId ?? '',
      phone: c.phone ?? '',
      email: c.email ?? '',
      address: c.address ?? '',
      creditLimit: Number(c.creditLimit),
      currentBalance: Number(c.currentBalance),
      loyaltyPoints: c.loyaltyPoints,
      status: c.isActive ? 'Activo' : 'Inactivo',
      createdAt: c.createdAt.toLocaleString('es-PE', { timeZone: 'America/Lima' }),
    })));
  } catch (err) { next(err); }
});

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { page = '1', limit = '25', search, type, onlineOnly } = req.query as Record<string, string>;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const isOnlineOnly = onlineOnly === 'true';

    const where: Prisma.CustomerWhereInput = {
      deletedAt: null,
      ...(type ? { type: type as never } : {}),
      ...(isOnlineOnly ? { storeAccounts: { some: {} } } : {}),
      ...(search ? {
        OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search } },
          { taxId: { contains: search } },
        ],
      } : {}),
    };

    // Con el filtro de clientes de la tienda online, lo más útil es ver
    // primero a los que se acaban de registrar, no orden alfabético.
    const orderBy: Prisma.CustomerOrderByWithRelationInput = isOnlineOnly ? { createdAt: 'desc' } : { firstName: 'asc' };

    const [customers, total] = await prisma.$transaction([
      prisma.customer.findMany({
        where, skip, take: parseInt(limit), orderBy,
        include: { storeAccounts: { select: { id: true, email: true, authProvider: true, createdAt: true } } },
      }),
      prisma.customer.count({ where }),
    ]);

    res.json({ success: true, data: customers, pagination: { page: parseInt(page), limit: parseInt(limit), total, totalPages: Math.ceil(total / parseInt(limit)) } });
  } catch (err) { next(err); }
});

router.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Los campos vacíos llegan como null desde el formulario de Clientes
    // (igual que al editar); antes se rechazaban y no se podía crear un
    // cliente sin llenar todos los datos opcionales.
    const schema = z.object({
      taxId: z.string().optional().nullable(),
      taxIdType: z.string().optional().nullable(),
      firstName: z.string().min(1),
      lastName: z.string().optional().nullable(),
      businessName: z.string().optional().nullable(),
      email: z.string().email().optional().nullable().or(z.literal('').transform(() => null)),
      phone: z.string().optional().nullable(),
      address: z.string().optional().nullable(),
      type: z.enum(['REGULAR', 'WHOLESALE', 'VIP', 'CREDIT']).default('REGULAR'),
      creditLimit: z.number().min(0).default(0),
      notes: z.string().optional().nullable(),
    });
    const data = schema.parse(req.body) as Parameters<typeof prisma.customer.create>[0]['data'];
    const customer = await prisma.customer.create({ data });
    res.status(201).json({ success: true, data: customer });
  } catch (err) { next(err); }
});

router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!customer) { res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Cliente no encontrado.' } }); return; }
    res.json({ success: true, data: customer });
  } catch (err) { next(err); }
});

router.put('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = z.object({
      taxId: z.string().optional().nullable(),
      taxIdType: z.string().optional().nullable(),
      firstName: z.string().min(1),
      lastName: z.string().optional().nullable(),
      businessName: z.string().optional().nullable(),
      email: z.string().email().optional().nullable().or(z.literal('')),
      phone: z.string().optional().nullable(),
      address: z.string().optional().nullable(),
      type: z.enum(['REGULAR', 'WHOLESALE', 'VIP', 'CREDIT']).optional(),
      creditLimit: z.coerce.number().min(0).optional(),
      isActive: z.boolean().optional(),
      notes: z.string().optional().nullable(),
    });
    const data = schema.parse(req.body);
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!customer) { res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Cliente no encontrado.' } }); return; }
    const updated = await prisma.customer.update({ where: { id: req.params.id }, data });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
});

router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!customer) { res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Cliente no encontrado.' } }); return; }
    await prisma.customer.update({ where: { id: req.params.id }, data: { deletedAt: new Date(), isActive: false } });
    res.json({ success: true, message: 'Cliente eliminado.' });
  } catch (err) { next(err); }
});

// Reporte de consumos del cliente: cuánto compró de cada producto en un
// rango de fechas — mismo cálculo que ya usa el cliente para ver su propio
// consumo desde la tienda online (store-auth.service.ts), pero acá entra
// cualquiera del equipo directo por el id real del cliente en el ERP, sin
// depender de que tenga cuenta en la tienda ni de sumarlo a mano venta por
// venta.
router.get('/:id/consumption-report', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!customer) { res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Cliente no encontrado.' } }); return; }

    const { from, to } = z.object({
      from: z.coerce.date().optional(),
      to: z.coerce.date().optional(),
    }).parse(req.query);
    const now = new Date();
    const rangeTo = to ?? now;
    const rangeFrom = from ?? new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

    const grouped = await prisma.saleItem.groupBy({
      by: ['productId', 'productName'],
      where: {
        sale: {
          customerId: req.params.id,
          status: { in: ['COMPLETED', 'PARTIALLY_RETURNED'] },
          createdAt: { gte: rangeFrom, lte: rangeTo },
        },
      },
      _sum: { quantity: true, subtotal: true },
      _count: { _all: true },
      orderBy: { _sum: { quantity: 'desc' } },
    });

    const items = grouped.map((g) => ({
      productId: g.productId,
      productName: g.productName,
      quantity: Number(g._sum.quantity ?? 0),
      spent: Number(g._sum.subtotal ?? 0),
      timesPurchased: g._count._all,
    }));

    res.json({
      success: true,
      data: { items, totalUnits: items.reduce((s, i) => s + i.quantity, 0), totalSpent: items.reduce((s, i) => s + i.spent, 0) },
    });
  } catch (err) { next(err); }
});

router.get('/:id/sales', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { page = '1', limit = '20' } = req.query as Record<string, string>;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, deletedAt: null } });
    if (!customer) { res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Cliente no encontrado.' } }); return; }

    const [sales, total] = await prisma.$transaction([
      prisma.sale.findMany({
        where: { customerId: req.params.id },
        include: {
          payments: { select: { method: true, amount: true } },
          _count: { select: { items: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(limit),
      }),
      prisma.sale.count({ where: { customerId: req.params.id } }),
    ]);

    const totalSpent = await prisma.sale.aggregate({
      where: { customerId: req.params.id, status: 'COMPLETED' },
      _sum: { totalAmount: true },
    });

    res.json({
      success: true,
      data: sales,
      pagination: { page: parseInt(page), limit: parseInt(limit), total, totalPages: Math.ceil(total / parseInt(limit)) },
      totalSpent: Number(totalSpent._sum.totalAmount ?? 0),
    });
  } catch (err) { next(err); }
});

export default router;
