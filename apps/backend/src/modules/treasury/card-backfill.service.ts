// Corrección retroactiva de la cuenta POS / Tarjeta (dueño, 2026-12-01).
//
// Antes de existir la cuenta:
//  1. Las ventas con tarjeta del POS (y pedidos web pagados con tarjeta) no
//     entraban a Caja General: el cierre de caja solo depositaba efectivo,
//     Yape y Plin.
//  2. Los cobros de fiado con tarjeta entraban a Caja General como EFECTIVO
//     (methodToAccount mandaba todo lo que no era Yape/Plin a efectivo).
//
// Esto arma la lista de lo que falta (vista previa) y, al aplicarla, carga
// cada cobro en POS / Tarjeta con su fecha real (bruto + comisión aparte),
// saca de Efectivo lo que había entrado ahí por error y recalcula los saldos
// de la cuenta. Se puede correr las veces que sea: lo ya cargado se salta.
import { prisma } from '../../database/client';
import { netSalesByMethod } from '../../utils/session-sales';
import { isCardPaymentMethod, treasuryService } from './treasury.service';

const r2 = (n: number) => Math.round(n * 100) / 100;
const EPS = 0.005;

export type BackfillKind = 'SESSION' | 'SALE' | 'DEBT';

export interface BackfillItem {
  kind: BackfillKind;
  id: string;           // sesión, venta o grupo de abono
  date: string;         // fecha real del cobro
  label: string;
  gross: number;        // lo que pagó el cliente (venta + comisión)
  commission: number;
  net: number;
  // Solo fiados: el movimiento que entró a Efectivo por error y se corrige.
  wrongCashMovementId?: string;
}

async function existingCardRefs() {
  const rows = await prisma.treasuryMovement.findMany({
    where: { account: 'CARD', type: 'DEPOSIT', referenceId: { not: null } },
    select: { referenceType: true, referenceId: true },
  });
  return new Set(rows.map((r) => `${r.referenceType}:${r.referenceId}`));
}

export async function previewCardBackfill() {
  const done = await existingCardRefs();
  const items: BackfillItem[] = [];

  // 1) Cajas cerradas con ventas con tarjeta.
  const sessions = await prisma.cashSession.findMany({
    where: {
      status: 'CLOSED',
      sales: { some: { status: { not: 'CANCELLED' }, payments: { some: { method: { in: ['DEBIT_CARD', 'CREDIT_CARD'] } } } } },
    },
    include: {
      cashRegister: { select: { name: true } },
      sales: {
        where: { status: { not: 'CANCELLED' } },
        include: { payments: true, returns: { select: { totalAmount: true, refundMethod: true } } },
      },
    },
    orderBy: { closedAt: 'asc' },
  });
  for (const s of sessions) {
    if (done.has(`CASH_SESSION_CLOSE:${s.id}`)) continue;
    const { byMethod } = netSalesByMethod(s.sales);
    const sales = r2((byMethod['DEBIT_CARD'] ?? 0) + (byMethod['CREDIT_CARD'] ?? 0));
    const commission = r2(s.sales.flatMap((x) => x.payments)
      .filter((p) => isCardPaymentMethod(p.method)).reduce((n, p) => n + Number(p.commissionAmount ?? 0), 0));
    if (sales <= EPS) continue;
    const at = s.closedAt ?? s.openedAt;
    items.push({
      kind: 'SESSION', id: s.id, date: at.toISOString(),
      label: `Cierre de caja: ${s.cashRegister.name}`,
      gross: r2(sales + commission), commission, net: sales,
    });
  }

  // 2) Ventas con tarjeta sin caja (por si alguna quedó suelta).
  const loose = await prisma.sale.findMany({
    where: { cashSessionId: null, status: { not: 'CANCELLED' }, payments: { some: { method: { in: ['DEBIT_CARD', 'CREDIT_CARD'] } } } },
    include: { payments: true },
  });
  for (const sale of loose) {
    if (done.has(`SALE_CARD:${sale.id}`)) continue;
    const card = sale.payments.filter((p) => isCardPaymentMethod(p.method));
    const net = r2(card.reduce((n, p) => n + Number(p.amount), 0));
    const commission = r2(card.reduce((n, p) => n + Number(p.commissionAmount ?? 0), 0));
    if (net <= EPS) continue;
    items.push({
      kind: 'SALE', id: sale.id, date: sale.createdAt.toISOString(),
      label: `Venta ${sale.saleNumber} con tarjeta`, gross: r2(net + commission), commission, net,
    });
  }

  // 3) Cobros de fiado con tarjeta que entraron a Efectivo.
  const debtRows = await prisma.customerDebtPayment.findMany({
    where: { method: { in: ['DEBIT_CARD', 'CREDIT_CARD'] }, voidedAt: null },
    include: { customer: { select: { firstName: true, lastName: true, businessName: true } }, sale: { select: { saleNumber: true } } },
    orderBy: { paidAt: 'asc' },
  });
  const groups = new Map<string, typeof debtRows>();
  for (const r of debtRows) {
    const key = r.groupId ?? r.id;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const [groupId, rows] of groups) {
    if (done.has(`DEBT_PAYMENT:${groupId}`)) continue;
    const net = r2(rows.reduce((n, r) => n + Number(r.amount), 0));
    const commission = r2(rows.reduce((n, r) => n + Number(r.commissionAmount), 0));
    const gross = r2(net + commission);
    // El depósito equivocado en Efectivo (mismo grupo y monto). Abonos muy
    // antiguos sin grupo usaban el id del cliente como referencia.
    const t = rows[0].paidAt.getTime();
    const wrong = await prisma.treasuryMovement.findFirst({
      where: {
        account: 'CASH', type: 'DEPOSIT', referenceType: 'DEBT_PAYMENT',
        OR: [
          { referenceId: groupId },
          { referenceId: rows[0].customerId, createdAt: { gte: new Date(t - 10000), lte: new Date(t + 10000) } },
        ],
        amount: { gte: gross - 0.01, lte: gross + 0.01 },
      },
      select: { id: true },
    });
    const c = rows[0].customer;
    const name = c.businessName || [c.firstName, c.lastName].filter(Boolean).join(' ') || 'cliente';
    const sales = [...new Set(rows.map((r) => r.sale?.saleNumber).filter(Boolean))].join(', ');
    items.push({
      kind: 'DEBT', id: groupId, date: rows[0].paidAt.toISOString(),
      label: `Cobro de fiado (${name})${sales ? ` — ${sales}` : ''}`,
      gross, commission, net, wrongCashMovementId: wrong?.id,
    });
  }

  items.sort((a, b) => a.date.localeCompare(b.date));
  const totals = {
    count: items.length,
    gross: r2(items.reduce((n, i) => n + i.gross, 0)),
    commission: r2(items.reduce((n, i) => n + i.commission, 0)),
    net: r2(items.reduce((n, i) => n + i.net, 0)),
    // Lo que se saca de Efectivo porque había entrado ahí por error.
    fromCash: r2(items.filter((i) => i.wrongCashMovementId).reduce((n, i) => n + i.gross, 0)),
  };
  return { items, totals };
}

export async function applyCardBackfill(userId: string) {
  const { items, totals } = await previewCardBackfill();
  if (!items.length) return { applied: 0, totals, balance: await treasuryService.getBalance('CARD') };

  const balance = await prisma.$transaction(async (tx) => {
    for (const i of items) {
      const refType = i.kind === 'SESSION' ? 'CASH_SESSION_CLOSE' : i.kind === 'SALE' ? 'SALE_CARD' : 'DEBT_PAYMENT';
      await treasuryService.recordCardChargeInTx(tx, {
        gross: i.gross, commission: i.commission, userId, referenceType: refType, referenceId: i.id,
        description: `${i.label} (tarjeta, corrección)`, at: new Date(i.date),
      });
      // Lo que entró a Efectivo por error sale hoy de Efectivo, con su detalle.
      if (i.wrongCashMovementId) {
        await treasuryService.recordMovementInTx(
          tx, 'WITHDRAWAL', i.gross,
          `Corrección: ${i.label} fue con tarjeta, no efectivo (pasa a POS / Tarjeta)`,
          userId, 'CARD_BACKFILL_FIX', i.id, 'CASH',
        );
      }
    }
    return treasuryService.rebuildBalancesInTx(tx, 'CARD');
  }, { timeout: 60_000 });

  return { applied: items.length, totals, balance };
}

