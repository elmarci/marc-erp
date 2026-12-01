// Fiados (cuentas por cobrar a clientes): estado de cuenta, cobro con pago
// mixto (efectivo + Yape + tarjeta…), anulación de un abono mal registrado,
// lista de clientes que deben y conciliación del saldo guardado.
//
// Fuente de verdad de la deuda: las ventas fiadas (Sale.totalAmount -
// Sale.paidAmount). Customer.currentBalance es un contador que se mueve junto
// con ellas; si alguna vez se desfasa, /:id/recalculate-balance lo corrige.
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { Prisma } from '@prisma/client';
import { prisma } from '../../database/client';
import { authorizeMinRole } from '../../middleware/auth';
import { BusinessError, NotFoundError } from '../../utils/errors';
import { getSettingValues } from '../../utils/settings';
import { cardCommission, isCardMethod } from '../../utils/commission';
import { treasuryService, methodToAccount, CARD_COMMISSION_VOID_REF } from '../treasury/treasury.service';
import { emitEvent } from '../../config/socket';

const router = Router();

// Estados en los que una venta fiada sigue debiéndose (una devolución parcial
// no toca la deuda).
const OPEN_STATUSES: Prisma.SaleWhereInput['status'] = { in: ['COMPLETED', 'PARTIALLY_RETURNED'] };
const DEBT_METHODS = ['CASH', 'YAPE', 'PLIN', 'TRANSFER', 'DEBIT_CARD', 'CREDIT_CARD', 'OTHER'] as const;
const EPS = 0.009;

// Todo el dinero se maneja en céntimos exactos: los floats sueltos (0.1+0.2)
// eran los que dejaban saldos como -0.05 o 0.30000000004.
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const customerName = (c: { firstName: string | null; lastName: string | null; businessName: string | null }) =>
  `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || c.businessName || 'cliente';

async function findCustomer(id: string) {
  const customer = await prisma.customer.findFirst({ where: { id, deletedAt: null } });
  if (!customer) throw new NotFoundError('Cliente');
  return customer;
}

// Monto que se fió en una venta: la parte pagada con "Fiado". Las ventas
// antiguas sin ese detalle se toman completas.
function creditAmountOf(sale: { totalAmount: Prisma.Decimal; payments: Array<{ method: string; amount: Prisma.Decimal }> }) {
  const credit = sale.payments.filter((p) => p.method === 'CREDIT').reduce((s, p) => s + Number(p.amount), 0);
  return r2(credit > 0 ? Math.min(credit, Number(sale.totalAmount)) : Number(sale.totalAmount));
}

async function pendingSales(customerId: string, withItems = false) {
  const sales = await prisma.sale.findMany({
    where: { customerId, isCredit: true, status: OPEN_STATUSES },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, saleNumber: true, createdAt: true, totalAmount: true, paidAmount: true,
      payments: { select: { method: true, amount: true } },
      items: { select: { productName: true, quantity: true, unitPrice: true, subtotal: true } },
    },
  });
  return sales
    .map((s) => {
      const outstanding = r2(Number(s.totalAmount) - Number(s.paidAmount));
      const creditAmount = Math.max(creditAmountOf(s), outstanding);
      return {
        id: s.id, saleNumber: s.saleNumber, createdAt: s.createdAt,
        totalAmount: Number(s.totalAmount),
        creditAmount,
        paidOnCredit: r2(creditAmount - outstanding),
        outstanding,
        items: withItems ? s.items.map((i) => ({
          productName: i.productName, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice), subtotal: Number(i.subtotal),
        })) : undefined,
      };
    })
    .filter((s) => s.outstanding > EPS);
}

// Abonos agrupados (un cobro = varias filas, una por venta y método).
async function paymentGroups(customerId: string, where: Prisma.CustomerDebtPaymentWhereInput = {}) {
  const rows = await prisma.customerDebtPayment.findMany({
    where: { customerId, ...where },
    orderBy: { paidAt: 'desc' },
    include: { sale: { select: { saleNumber: true, createdAt: true } } },
  });
  const userIds = [...new Set(rows.flatMap((r) => [r.userId, r.voidedById]).filter((x): x is string => !!x))];
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const userName = (id: string | null) => {
    const u = users.find((x) => x.id === id);
    return u ? `${u.firstName} ${u.lastName ?? ''}`.trim() : null;
  };

  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.groupId ?? r.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }

  return Array.from(groups.entries()).map(([groupId, g]) => {
    const parts = new Map<string, { method: string; amount: number; commission: number; reference: string | null }>();
    const applied = new Map<string, { saleId: string | null; saleNumber: string | null; saleDate: Date | null; amount: number }>();
    for (const r of g) {
      const p = parts.get(r.method) ?? { method: r.method, amount: 0, commission: 0, reference: null };
      p.amount = r2(p.amount + Number(r.amount));
      p.commission = r2(p.commission + Number(r.commissionAmount));
      p.reference = p.reference ?? r.reference;
      parts.set(r.method, p);
      const k = r.saleId ?? r.id;
      const a = applied.get(k) ?? { saleId: r.saleId, saleNumber: r.sale?.saleNumber ?? null, saleDate: r.sale?.createdAt ?? null, amount: 0 };
      a.amount = r2(a.amount + Number(r.amount));
      applied.set(k, a);
    }
    const first = g[0];
    return {
      groupId,
      paidAt: first.paidAt,
      amount: r2(g.reduce((s, r) => s + Number(r.amount), 0)),
      commission: r2(g.reduce((s, r) => s + Number(r.commissionAmount), 0)),
      notes: first.notes,
      method: parts.size === 1 ? first.method : 'MIXED',
      parts: Array.from(parts.values()),
      allocations: Array.from(applied.values()),
      cashierName: userName(first.userId),
      voidedAt: first.voidedAt,
      voidReason: first.voidReason,
      voidedByName: userName(first.voidedById),
    };
  }).sort((a, b) => new Date(b.paidAt).getTime() - new Date(a.paidAt).getTime());
}

/* ─── Lista de clientes que deben ───────────────────────────────────────── */
router.get('/receivables', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await prisma.$queryRaw<Array<{
      customer_id: string; outstanding: Prisma.Decimal; sales: bigint; oldest: Date; latest: Date;
    }>>`
      SELECT s.customer_id,
             SUM(s.total_amount - s.paid_amount) AS outstanding,
             COUNT(*) AS sales, MIN(s.created_at) AS oldest, MAX(s.created_at) AS latest
      FROM sales s
      JOIN customers c ON c.id = s.customer_id AND c.deleted_at IS NULL
      WHERE s.is_credit = true AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED')
        AND s.total_amount - s.paid_amount > 0.009
      GROUP BY s.customer_id`;
    const customers = await prisma.customer.findMany({
      where: { id: { in: rows.map((r) => r.customer_id) } },
      select: { id: true, firstName: true, lastName: true, businessName: true, phone: true, currentBalance: true, creditLimit: true },
    });
    const lastPayments = await prisma.customerDebtPayment.groupBy({
      by: ['customerId'], where: { customerId: { in: rows.map((r) => r.customer_id) }, voidedAt: null }, _max: { paidAt: true },
    });
    const data = rows.map((r) => {
      const c = customers.find((x) => x.id === r.customer_id)!;
      return {
        customerId: r.customer_id,
        name: customerName(c),
        phone: c.phone,
        outstanding: r2(Number(r.outstanding)),
        storedBalance: Number(c.currentBalance),
        creditLimit: Number(c.creditLimit),
        sales: Number(r.sales),
        oldest: r.oldest,
        latest: r.latest,
        lastPaymentAt: lastPayments.find((p) => p.customerId === r.customer_id)?._max.paidAt ?? null,
      };
    }).sort((a, b) => b.outstanding - a.outstanding);
    res.json({ success: true, data, total: r2(data.reduce((s, d) => s + d.outstanding, 0)) });
  } catch (err) { next(err); }
});

/* ─── Ventas fiadas pendientes ──────────────────────────────────────────── */
router.get('/:id/unpaid-sales', async (req: Request, res: Response, next: NextFunction) => {
  try {
    await findCustomer(req.params.id);
    res.json({ success: true, data: await pendingSales(req.params.id) });
  } catch (err) { next(err); }
});

/* ─── Estado de cuenta (liquidación) — no cobra nada ─────────────────────── */
router.get('/:id/statement', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customer = await findCustomer(req.params.id);
    const sales = await pendingSales(customer.id, true);
    // Abonos desde la compra pendiente más antigua (o los últimos 30 días si
    // ya no debe nada), para que se vea qué se descontó.
    const since = sales[0]?.createdAt ?? new Date(Date.now() - 30 * 86400000);
    const payments = (await paymentGroups(customer.id, { paidAt: { gte: since }, voidedAt: null }));
    const totalOutstanding = r2(sales.reduce((s, x) => s + x.outstanding, 0));
    res.json({
      success: true,
      data: {
        customer: {
          id: customer.id, name: customerName(customer), phone: customer.phone,
          taxId: customer.taxId, taxIdType: customer.taxIdType, address: customer.address,
          creditLimit: Number(customer.creditLimit),
        },
        generatedAt: new Date(),
        sales,
        payments,
        totals: {
          credit: r2(sales.reduce((s, x) => s + x.creditAmount, 0)),
          paidOnCredit: r2(sales.reduce((s, x) => s + x.paidOnCredit, 0)),
          outstanding: totalOutstanding,
          storedBalance: Number(customer.currentBalance),
        },
      },
    });
  } catch (err) { next(err); }
});

/* ─── Registrar un abono (uno o varios métodos) ─────────────────────────────
   El monto se reparte solo, de la compra más antigua a la más nueva, entre
   las ventas elegidas (o todas). Así "me debe 255.60 y me paga 200" cubre
   las más antiguas hasta donde alcance y deja la última a medias.

   A dónde va el dinero (igual que antes, ahora por cada parte):
   - Efectivo con una caja abierta: movimiento de ESA sesión (llega a Caja
     General al cerrarla, y así el arqueo cuadra).
   - Yape/Plin/tarjeta, o efectivo sin caja abierta: directo a Caja General.
   La comisión de tarjeta se cobra encima y no reduce la deuda. */
router.post('/:id/payments', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = z.object({
      saleIds: z.array(z.string().uuid()).optional(),
      parts: z.array(z.object({
        method: z.enum(DEBT_METHODS),
        amount: z.coerce.number().positive(),
        reference: z.string().trim().max(60).optional(),
      })).min(1).max(5),
      notes: z.string().trim().max(300).optional(),
      cashSessionId: z.string().uuid().optional(),
    }).parse(req.body);

    const customer = await findCustomer(req.params.id);
    const all = await pendingSales(customer.id);
    const chosen = body.saleIds?.length ? all.filter((s) => body.saleIds!.includes(s.id)) : all;
    if (chosen.length === 0) throw new BusinessError('No hay ventas fiadas pendientes para aplicar este pago.');

    const parts = body.parts.map((p) => ({ ...p, amount: r2(p.amount) })).filter((p) => p.amount > 0);
    const total = r2(parts.reduce((s, p) => s + p.amount, 0));
    const chosenTotal = r2(chosen.reduce((s, x) => s + x.outstanding, 0));
    if (total <= 0) throw new BusinessError('Ingresa un monto mayor a 0.');
    if (total > chosenTotal + EPS) {
      throw new BusinessError(`El pago (S/ ${total.toFixed(2)}) es mayor a lo que debe en lo elegido (S/ ${chosenTotal.toFixed(2)}).`);
    }

    const cfg = await getSettingValues(['card_commission_percent']);
    const commissionPercent = Number(cfg['card_commission_percent'] ?? 3.5) || 0;

    let cashSession: { id: string } | null = null;
    if (body.cashSessionId && parts.some((p) => p.method === 'CASH')) {
      cashSession = await prisma.cashSession.findFirst({ where: { id: body.cashSessionId, status: 'OPEN' }, select: { id: true } });
    }

    // Reparto: cada parte llena las ventas en orden (más antigua primero).
    const queue = chosen.map((s) => ({ ...s, left: s.outstanding }));
    const rows: Array<{ saleId: string; saleNumber: string; method: string; amount: number; commission: number; reference?: string }> = [];
    for (const p of parts) {
      let left = p.amount;
      let commission = isCardMethod(p.method) ? cardCommission(p.amount, commissionPercent) : 0;
      for (const s of queue) {
        if (left <= EPS) break;
        if (s.left <= EPS) continue;
        const take = r2(Math.min(left, s.left));
        rows.push({ saleId: s.id, saleNumber: s.saleNumber, method: p.method, amount: take, commission, reference: p.reference });
        commission = 0; // la comisión de la parte queda en su primera fila
        s.left = r2(s.left - take);
        left = r2(left - take);
      }
    }

    const groupId = uuidv4();
    const name = customerName(customer);
    const saleNumbers = [...new Set(rows.map((r) => r.saleNumber))];
    const description = `Cobro de fiado (${name}) — ${saleNumbers.join(', ')}`;
    const paidAt = new Date();

    await prisma.$transaction(async (tx) => {
      for (const r of rows) {
        await tx.sale.update({ where: { id: r.saleId }, data: { paidAmount: { increment: r.amount } } });
        await tx.customerDebtPayment.create({
          data: {
            customerId: customer.id, saleId: r.saleId, amount: r.amount, method: r.method, notes: body.notes,
            groupId, paidAt, commissionAmount: r.commission, reference: r.reference,
            cashSessionId: r.method === 'CASH' ? cashSession?.id : undefined, userId: req.user!.sub,
          },
        });
      }
      await tx.customer.update({ where: { id: customer.id }, data: { currentBalance: { decrement: total } } });

      for (const p of parts) {
        const commission = isCardMethod(p.method) ? cardCommission(p.amount, commissionPercent) : 0;
        const money = r2(p.amount + commission);
        if (p.method === 'CASH' && cashSession) {
          await tx.cashMovement.create({
            data: {
              cashSessionId: cashSession.id, type: 'DEPOSIT', amount: money, reason: description, notes: body.notes,
              referenceType: 'DEBT_PAYMENT', referenceId: groupId,
            },
          });
        } else if (isCardMethod(p.method)) {
          // POS / Tarjeta: entra lo cobrado y sale aparte la comisión de Izipay.
          await treasuryService.recordCardChargeInTx(tx, {
            gross: money, commission, userId: req.user!.sub, referenceType: 'DEBT_PAYMENT', referenceId: groupId,
            description: `${description}${p.reference ? ` · Op. ${p.reference}` : ''}`,
          });
        } else {
          await treasuryService.recordMovementInTx(
            tx, 'DEPOSIT', money, `${description}${p.reference ? ` · Op. ${p.reference}` : ''}`, req.user!.sub,
            'DEBT_PAYMENT', groupId, methodToAccount(p.method),
          );
        }
      }
    });

    emitEvent('erp:cash-updated');
    const remaining = r2((await pendingSales(customer.id)).reduce((s, x) => s + x.outstanding, 0));
    const [group] = await paymentGroups(customer.id, { groupId });
    res.json({ success: true, data: { ...group, remaining, customerName: name, cashInRegister: !!cashSession } });
  } catch (err) { next(err); }
});

/* ─── Historial de abonos ───────────────────────────────────────────────── */
router.get('/:id/debt-payments', async (req: Request, res: Response, next: NextFunction) => {
  try {
    await findCustomer(req.params.id);
    res.json({ success: true, data: await paymentGroups(req.params.id) });
  } catch (err) { next(err); }
});

/* ─── Anular un abono (se registró pero no pagó) ─────────────────────────────
   La deuda vuelve a las mismas ventas y el dinero sale de donde entró: de la
   caja si sigue abierta, si no de Caja General. */
router.post('/:id/debt-payments/:groupId/void', authorizeMinRole('SUPERVISOR'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = z.object({ reason: z.string().trim().min(3, 'Escribe el motivo.').max(200) }).parse(req.body);
    const customer = await findCustomer(req.params.id);
    const { groupId } = req.params;
    const rows = await prisma.customerDebtPayment.findMany({
      where: { customerId: customer.id, OR: [{ groupId }, { id: groupId, groupId: null }] },
      include: { sale: { select: { saleNumber: true } } },
    });
    if (rows.length === 0) throw new NotFoundError('Pago');
    if (rows.some((r) => r.voidedAt)) throw new BusinessError('Este pago ya fue anulado.');

    const total = r2(rows.reduce((s, r) => s + Number(r.amount), 0));
    const name = customerName(customer);
    const description = `Anulación de cobro de fiado (${name}) — ${[...new Set(rows.map((r) => r.sale?.saleNumber).filter(Boolean))].join(', ')}`;

    // Dinero por método (+ comisión) y la caja en la que entró el efectivo.
    const byMethod = new Map<string, { amount: number; sessionId: string | null }>();
    for (const r of rows) {
      const m = byMethod.get(r.method) ?? { amount: 0, sessionId: r.cashSessionId };
      m.amount = r2(m.amount + Number(r.amount) + Number(r.commissionAmount));
      byMethod.set(r.method, m);
    }
    // Abonos anteriores a este cambio no guardaban la caja: se busca el
    // movimiento de caja que crearon (mismo cliente, mismo monto, mismo momento).
    const cash = byMethod.get('CASH');
    if (cash && !cash.sessionId) {
      const t = rows[0].paidAt.getTime();
      const mv = await prisma.cashMovement.findFirst({
        where: {
          type: 'DEPOSIT', referenceType: 'DEBT_PAYMENT',
          referenceId: { in: [groupId, customer.id] },
          amount: cash.amount,
          createdAt: { gte: new Date(t - 10000), lte: new Date(t + 10000) },
        },
        select: { cashSessionId: true },
      });
      cash.sessionId = mv?.cashSessionId ?? null;
    }

    await prisma.$transaction(async (tx) => {
      for (const r of rows) {
        if (r.saleId) await tx.sale.update({ where: { id: r.saleId }, data: { paidAmount: { decrement: Number(r.amount) } } });
      }
      await tx.customerDebtPayment.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { voidedAt: new Date(), voidedById: req.user!.sub, voidReason: reason },
      });
      await tx.customer.update({ where: { id: customer.id }, data: { currentBalance: { increment: total } } });

      for (const [method, m] of byMethod) {
        const openSession = method === 'CASH' && m.sessionId
          ? await tx.cashSession.findFirst({ where: { id: m.sessionId, status: 'OPEN' }, select: { id: true } })
          : null;
        if (openSession) {
          await tx.cashMovement.create({
            data: {
              cashSessionId: openSession.id, type: 'WITHDRAWAL', amount: m.amount, reason: description, notes: reason,
              referenceType: 'DEBT_PAYMENT_VOID', referenceId: groupId,
            },
          });
        } else if (isCardMethod(method)) {
          // Tarjeta: se revierte en la cuenta donde entró. Si ya estaba en
          // POS / Tarjeta, también vuelve la comisión que se había descontado.
          const inCard = await tx.treasuryMovement.findFirst({
            where: { account: 'CARD', type: 'DEPOSIT', referenceType: 'DEBT_PAYMENT', referenceId: groupId }, select: { id: true },
          });
          await treasuryService.recordMovementInTx(
            tx, 'WITHDRAWAL', m.amount, `${description} · ${reason}`, req.user!.sub, 'DEBT_PAYMENT_VOID', groupId, inCard ? 'CARD' : 'CASH',
          );
          const commission = r2(rows.filter((r) => r.method === method).reduce((n, r) => n + Number(r.commissionAmount), 0));
          if (inCard && commission > 0) {
            await treasuryService.recordMovementInTx(
              tx, 'DEPOSIT', commission, `Comisión Izipay revertida — ${description}`, req.user!.sub, CARD_COMMISSION_VOID_REF, groupId, 'CARD',
            );
          }
        } else {
          await treasuryService.recordMovementInTx(
            tx, 'WITHDRAWAL', m.amount, `${description} · ${reason}`, req.user!.sub, 'DEBT_PAYMENT_VOID', groupId, methodToAccount(method),
          );
        }
      }
    });

    emitEvent('erp:cash-updated');
    res.json({ success: true, data: { restored: total } });
  } catch (err) { next(err); }
});

/* ─── Corregir el saldo guardado para que cuadre con las ventas ──────────── */
router.post('/:id/recalculate-balance', authorizeMinRole('ADMIN'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customer = await findCustomer(req.params.id);
    const outstanding = r2((await pendingSales(customer.id)).reduce((s, x) => s + x.outstanding, 0));
    const updated = await prisma.customer.update({ where: { id: customer.id }, data: { currentBalance: outstanding } });
    res.json({ success: true, data: { before: Number(customer.currentBalance), after: Number(updated.currentBalance) } });
  } catch (err) { next(err); }
});

export default router;
