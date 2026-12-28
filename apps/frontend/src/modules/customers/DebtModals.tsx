// Fiados: estado de cuenta (se imprime o envía SIN cobrar), cobro con monto
// libre y pago mixto, y anulación de un abono mal registrado.
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check as CheckIcon, ChevronDown, ChevronUp, DollarSign, FileText, MessageCircle, Plus, Printer, X } from 'lucide-react';
import { toast } from 'sonner';
import { Btn, Check, Field, Modal, Toggle, fieldCls } from '@/components/erp';
import { api, getErrorMessage } from '@/services/api';
import { cn, formatCurrency, formatDateTime } from '@/lib/utils';
import { cardCommission, isCardMethod, DEFAULT_CARD_COMMISSION_PERCENT } from '@/lib/commission';
import { usePosStore } from '@/stores/posStore';
import {
  methodLabel, openWhatsApp, printDebtReceiptThermal, printStatementA4, printStatementThermal, receiptWhatsAppText,
  type DebtPaymentGroup, type Statement, type StatementSale,
} from './debtDocs';
import { prepareStatementMessage, sendStatementWhatsApp } from './statementPdf';
import { PAYMENT_METHODS_OPTS, fullName, type Customer } from './types';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

function invalidateDebt(qc: ReturnType<typeof useQueryClient>, customerId: string) {
  for (const key of [['customers'], ['customer-sales', customerId], ['customer-unpaid-sales', customerId],
    ['customer-debt-payments', customerId], ['customer-statement', customerId], ['receivables']]) {
    qc.invalidateQueries({ queryKey: key });
  }
}

function useStatement(customerId: string) {
  return useQuery({
    queryKey: ['customer-statement', customerId],
    queryFn: async () => (await api.get<{ data: Statement }>(`/customers/${customerId}/statement`)).data.data,
  });
}

function useCommissionPercent() {
  const { data } = useQuery({
    queryKey: ['settings'],
    queryFn: async () => (await api.get<{ data: Array<{ key: string; value: string }> }>('/settings')).data.data,
    staleTime: 5 * 60 * 1000,
  });
  const raw = data?.find((s) => s.key === 'card_commission_percent')?.value;
  return raw != null ? Number(raw) || 0 : DEFAULT_CARD_COMMISSION_PERCENT;
}

/* Fila de una compra fiada: lo que DEBE va resaltado; el total de la venta
   solo aparece chico cuando no se fió completa (venta 25.00, fiado 0.30). */
function SaleDebtRow({ s, expanded, onToggle }: { s: StatementSale; expanded?: boolean; onToggle?: () => void }) {
  const partial = s.creditAmount < s.totalAmount - 0.009;
  return (
    <div>
      <button type="button" onClick={onToggle} disabled={!onToggle}
        className={cn('flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-table', onToggle && 'hover:bg-surface-2')}>
        <span className="min-w-0">
          <span className="block font-mono text-meta font-medium text-ink">{s.saleNumber}</span>
          <span className="block text-meta text-ink-muted">
            {formatDateTime(s.createdAt)}
            {partial && <> · venta {formatCurrency(s.totalAmount)}, fiado {formatCurrency(s.creditAmount)}</>}
            {s.paidOnCredit > 0.009 && <> · abonado {formatCurrency(s.paidOnCredit)}</>}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span className="text-right">
            <span className="block text-meta text-ink-muted">Debe</span>
            <span className="block font-semibold tabular-nums text-bad-ink">{formatCurrency(s.outstanding)}</span>
          </span>
          {onToggle && (expanded ? <ChevronUp className="size-4 text-ink-muted" /> : <ChevronDown className="size-4 text-ink-muted" />)}
        </span>
      </button>
      {expanded && s.items && (
        <div className="flex flex-col gap-0.5 bg-surface-2 px-3 py-2 pl-6">
          {s.items.map((i, idx) => (
            <div key={idx} className="flex justify-between gap-3 text-meta text-ink-muted">
              <span className="truncate">{i.quantity} × {i.productName}</span>
              <span className="tabular-nums">{formatCurrency(i.subtotal)}</span>
            </div>
          ))}
          <div className="mt-1 flex justify-between text-meta font-medium text-ink">
            <span>Total de la venta</span><span className="tabular-nums">{formatCurrency(s.totalAmount)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Estado de cuenta ──────────────────────────────────────────────────── */
export function StatementModal({ customer, onClose, onCollect }: { customer: Customer; onClose: () => void; onCollect: () => void }) {
  const { data: st, isLoading } = useStatement(customer.id);
  // Se arma apenas carga la cuenta: el celular solo deja compartir un archivo
  // si el menú se abre enseguida después del toque.
  const { data: message } = useQuery({
    queryKey: ['customer-statement-pdf', customer.id, st?.generatedAt],
    queryFn: () => prepareStatementMessage(st!),
    enabled: !!st, staleTime: Infinity, gcTime: 0, retry: false,
  });
  const [withItems, setWithItems] = useState(true);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try { await fn(); } catch (e) { toast.error(getErrorMessage(e)); } finally { setBusy(null); }
  };

  const sendWhatsApp = async (statement: Statement) => {
    const how = await sendStatementWhatsApp(customer.phone, message ?? await prepareStatementMessage(statement));
    if (how === 'downloaded') toast.success('PDF descargado. Arrástralo al chat de WhatsApp para adjuntarlo.', { duration: 10000 });
    if (how === 'shared') toast.success('Si el mensaje no salió junto al PDF, pégalo en el chat: ya está copiado.', { duration: 8000 });
  };

  return (
    <Modal open onOpenChange={(o) => !o && onClose()} size="md" title="Estado de cuenta" description={`${fullName(customer)} · solo informa, no cobra`}
      footer={<>
        <Btn onClick={() => st && run('wa', () => sendWhatsApp(st))} disabled={!st} loading={busy === 'wa'}>
          <MessageCircle />WhatsApp
        </Btn>
        <Btn onClick={() => st && run('a4', () => printStatementA4(st, withItems))} disabled={!st} loading={busy === 'a4'}><FileText />A4 / PDF</Btn>
        <Btn onClick={() => st && run('tk', () => printStatementThermal(st, withItems))} disabled={!st} loading={busy === 'tk'}><Printer />Ticketera</Btn>
        {st && st.totals.outstanding > 0 && <Btn variant="primary" onClick={onCollect}><DollarSign />Cobrar</Btn>}
      </>}>
      {isLoading || !st ? <p className="py-8 text-center text-table text-ink-muted">Cargando…</p> : (
        <div className="flex flex-col gap-4">
          <div className="flex items-end justify-between gap-3 rounded-ctl bg-brand-soft px-4 py-3">
            <div>
              <p className="text-meta text-ink-muted">Total a pagar</p>
              <p className="text-kpi font-semibold tabular-nums text-ink">{formatCurrency(st.totals.outstanding)}</p>
            </div>
            <p className="text-right text-meta text-ink-muted">
              {st.sales.length} compra{st.sales.length !== 1 ? 's' : ''} pendiente{st.sales.length !== 1 ? 's' : ''}
              {st.totals.paidOnCredit > 0.009 && <><br />ya abonó {formatCurrency(st.totals.paidOnCredit)}</>}
            </p>
          </div>

          <label className="flex items-center justify-between gap-3 text-table">
            <span>Imprimir con el detalle de productos</span>
            <Toggle on={withItems} onChange={setWithItems} label="Detalle de productos" />
          </label>

          {st.sales.length === 0 ? <p className="py-4 text-center text-table text-ink-muted">No tiene compras fiadas pendientes.</p> : (
            <div className="divide-y divide-line overflow-hidden rounded-ctl border border-line">
              {st.sales.map((s) => (
                <SaleDebtRow key={s.id} s={s} expanded={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)} />
              ))}
            </div>
          )}

          {st.payments.length > 0 && (
            <div className="flex flex-col gap-1">
              <p className="text-table font-medium">Abonos recibidos</p>
              {st.payments.map((p) => (
                <div key={p.groupId} className="flex justify-between text-meta text-ink-muted">
                  <span>{formatDateTime(p.paidAt)} · {p.parts.map((x) => methodLabel(x.method)).join(' + ')}</span>
                  <span className="tabular-nums">{formatCurrency(p.amount)}</span>
                </div>
              ))}
            </div>
          )}
          <p className="text-meta text-ink-muted">WhatsApp lleva el mensaje y un PDF con todo el detalle. En el celular eliges el chat del cliente; en la PC el PDF se descarga y lo arrastras al chat.</p>
        </div>
      )}
    </Modal>
  );
}

/* ─── Cobrar (monto libre, uno o varios medios) ─────────────────────────── */
interface PartForm { key: number; method: string; amount: string; reference: string }
const NEEDS_REF = ['YAPE', 'PLIN', 'TRANSFER', 'DEBIT_CARD', 'CREDIT_CARD'];
const AUTO_PRINT_KEY = 'marc.fiados.imprimirRecibo';

export function DebtPaymentModal({ customer, onClose, onPaid }: { customer: Customer; onClose: () => void; onPaid: () => void }) {
  const queryClient = useQueryClient();
  const cashSessionId = usePosStore((s) => s.cashSessionId);
  const pct = useCommissionPercent();
  const { data: st, isLoading } = useStatement(customer.id);
  const sales = useMemo(() => st?.sales ?? [], [st]);

  const [selected, setSelected] = useState<Set<string> | null>(null); // null = todas
  const [amount, setAmount] = useState<string | null>(null); // null = todo lo elegido
  const [parts, setParts] = useState<PartForm[]>([{ key: 0, method: 'CASH', amount: '', reference: '' }]);
  const [tendered, setTendered] = useState('');
  const [notes, setNotes] = useState('');
  const [autoPrint, setAutoPrint] = useState(() => { try { return localStorage.getItem(AUTO_PRINT_KEY) !== 'false'; } catch { return true; } });
  const [done, setDone] = useState<{ group: DebtPaymentGroup; remaining: number; tendered?: number; change?: number } | null>(null);

  useEffect(() => { try { localStorage.setItem(AUTO_PRINT_KEY, String(autoPrint)); } catch { /* sin almacenamiento */ } }, [autoPrint]);

  const chosen = sales.filter((s) => !selected || selected.has(s.id));
  const chosenTotal = r2(chosen.reduce((s, x) => s + x.outstanding, 0));
  const total = amount == null ? chosenTotal : r2(parseFloat(amount) || 0);

  // La primera fila se completa sola con lo que falta; las demás se escriben.
  const others = r2(parts.slice(1).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0));
  const partAmounts = parts.map((p, i) => (i === 0 ? r2(total - others) : r2(parseFloat(p.amount) || 0)));
  const commissions = parts.map((p, i) => (isCardMethod(p.method) ? cardCommission(partAmounts[i], pct) : 0));
  const commission = r2(commissions.reduce((s, c) => s + c, 0));
  const cashIdx = parts.findIndex((p) => p.method === 'CASH');
  const cashAmount = cashIdx >= 0 ? partAmounts[cashIdx] : 0;
  const tenderedNum = parseFloat(tendered) || 0;
  const change = cashIdx >= 0 && tenderedNum > cashAmount ? r2(tenderedNum - cashAmount) : 0;

  // Vista previa del reparto: de la compra más antigua a la más nueva.
  const preview = useMemo(() => {
    let left = total;
    const m = new Map<string, number>();
    for (const s of chosen) { const take = Math.max(0, Math.min(left, s.outstanding)); m.set(s.id, r2(take)); left = r2(left - take); }
    return m;
  }, [chosen, total]);

  const error = total <= 0 ? 'Ingresa cuánto paga.'
    : total > chosenTotal + 0.009 ? `No puede pagar más de lo que debe en lo elegido (${formatCurrency(chosenTotal)}).`
    : partAmounts.some((a) => a <= 0) ? 'Cada medio de pago debe tener un monto mayor a 0.'
    : null;

  const toggle = (id: string) => {
    const next = new Set(selected ?? sales.map((s) => s.id));
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelected(next.size === sales.length ? null : next);
    setAmount(null);
  };

  const mutation = useMutation({
    mutationFn: async () => (await api.post<{ data: DebtPaymentGroup & { remaining: number; customerName: string } }>(`/customers/${customer.id}/payments`, {
      saleIds: selected ? [...selected] : undefined,
      parts: parts.map((p, i) => ({ method: p.method, amount: partAmounts[i], reference: p.reference.trim() || undefined })),
      notes: notes.trim() || undefined,
      cashSessionId: cashSessionId ?? undefined,
    })).data.data,
    onSuccess: (res) => {
      invalidateDebt(queryClient, customer.id);
      const extras = { tendered: change > 0 ? tenderedNum : undefined, change: change > 0 ? change : undefined };
      setDone({ group: res, remaining: res.remaining, ...extras });
      toast.success(`Abono de ${formatCurrency(res.amount)} registrado. Queda debiendo ${formatCurrency(res.remaining)}.`);
      if (autoPrint) printDebtReceiptThermal(res, { customerName: fullName(customer), remaining: res.remaining, ...extras });
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  if (done) {
    const extras = { customerName: fullName(customer), remaining: done.remaining, tendered: done.tendered, change: done.change };
    return (
      <Modal open onOpenChange={(o) => !o && onPaid()} size="sm" title="Pago registrado" description={fullName(customer)}
        footer={<>
          <Btn onClick={async () => openWhatsApp(customer.phone, await receiptWhatsAppText(done.group, extras))}><MessageCircle />WhatsApp</Btn>
          <Btn onClick={() => printDebtReceiptThermal(done.group, extras)}><Printer />Imprimir recibo</Btn>
          <Btn variant="primary" onClick={onPaid}><CheckIcon />Listo</Btn>
        </>}>
        <div className="flex flex-col gap-3 text-table">
          <div className="flex justify-between"><span className="text-ink-muted">Abonó</span><span className="font-semibold tabular-nums">{formatCurrency(done.group.amount)}</span></div>
          {done.group.parts.map((p) => (
            <div key={p.method} className="flex justify-between text-meta text-ink-muted">
              <span>{methodLabel(p.method)}{p.reference ? ` · Op. ${p.reference}` : ''}</span>
              <span className="tabular-nums">{formatCurrency(p.amount)}{p.commission > 0 ? ` + ${formatCurrency(p.commission)} comisión` : ''}</span>
            </div>
          ))}
          {done.change ? <div className="flex justify-between"><span className="text-ink-muted">Vuelto</span><span className="font-semibold tabular-nums">{formatCurrency(done.change)}</span></div> : null}
          <div className="flex justify-between rounded-ctl bg-surface-2 px-3 py-2">
            <span>Queda debiendo</span><span className={cn('font-semibold tabular-nums', done.remaining > 0 ? 'text-bad-ink' : 'text-ok-ink')}>{formatCurrency(done.remaining)}</span>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onOpenChange={(o) => !o && onClose()} size="md" keepOpen title="Cobrar fiado" description={fullName(customer)}
      footer={<>
        <Btn onClick={onClose}>Cancelar</Btn>
        <Btn variant="primary" onClick={() => mutation.mutate()} loading={mutation.isPending} disabled={!!error || isLoading}>
          <DollarSign />Cobrar {formatCurrency(total + commission)}
        </Btn>
      </>}>
      {isLoading ? <p className="py-8 text-center text-table text-ink-muted">Cargando…</p>
        : sales.length === 0 ? <p className="py-8 text-center text-table text-ink-muted">Sin compras fiadas pendientes.</p> : (
        <div className="flex flex-col gap-4">
          <Field label="¿Cuánto paga? (S/)" hint={`Debe ${formatCurrency(chosenTotal)}${selected ? ' en lo elegido' : ' en total'}. Si paga menos, se cubren primero las compras más antiguas.`}>
            <div className="flex gap-2">
              <input type="number" inputMode="decimal" min={0.01} step={0.1} autoFocus
                value={amount ?? chosenTotal.toFixed(2)} onChange={(e) => setAmount(e.target.value)} onFocus={(e) => e.target.select()}
                className={cn(fieldCls, 'h-11 flex-1 text-right text-section font-semibold tabular-nums')} />
              {amount != null && <Btn className="h-11" onClick={() => setAmount(null)}>Todo</Btn>}
            </div>
          </Field>

          <div className="flex flex-col gap-2">
            <span className="text-table font-medium text-ink">Paga con</span>
            {parts.map((p, i) => (
              <div key={p.key} className="flex flex-col gap-1.5 rounded-ctl bg-surface-2 p-2">
                <div className="flex items-center gap-2">
                  <select aria-label="Medio de pago" className={cn(fieldCls, 'flex-1')} value={p.method}
                    onChange={(e) => setParts(parts.map((x) => (x.key === p.key ? { ...x, method: e.target.value } : x)))}>
                    {PAYMENT_METHODS_OPTS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  {i === 0 ? (
                    <span className="w-28 text-right text-section font-semibold tabular-nums">{formatCurrency(partAmounts[0])}</span>
                  ) : (
                    <input type="number" inputMode="decimal" min={0.01} step={0.1} aria-label="Monto" placeholder="0.00"
                      value={p.amount} onChange={(e) => setParts(parts.map((x) => (x.key === p.key ? { ...x, amount: e.target.value } : x)))}
                      className={cn(fieldCls, 'w-28 text-right tabular-nums')} />
                  )}
                  {i > 0 && (
                    <button type="button" aria-label="Quitar" onClick={() => setParts(parts.filter((x) => x.key !== p.key))}
                      className="grid size-8 place-items-center rounded-ctl text-ink-muted hover:bg-surface hover:text-ink"><X className="size-4" /></button>
                  )}
                </div>
                {NEEDS_REF.includes(p.method) && (
                  <input className={cn(fieldCls, 'h-8')} placeholder="N° de operación (opcional)" value={p.reference}
                    onChange={(e) => setParts(parts.map((x) => (x.key === p.key ? { ...x, reference: e.target.value } : x)))} />
                )}
                {isCardMethod(p.method) && commissions[i] > 0 && (
                  <p className="text-meta text-ink-muted">Comisión tarjeta +{pct}%: {formatCurrency(commissions[i])} · cobra en el POS <strong className="text-ink">{formatCurrency(partAmounts[i] + commissions[i])}</strong></p>
                )}
                {p.method === 'CASH' && (
                  <div className="flex flex-wrap items-center gap-2 text-meta">
                    <span className="whitespace-nowrap text-ink-muted">Entrega con</span>
                    <input type="number" inputMode="decimal" min={0} step={0.1} placeholder="opcional" value={tendered}
                      onChange={(e) => setTendered(e.target.value)} className={cn(fieldCls, 'h-8 w-24 text-right tabular-nums')} />
                    {change > 0 && <span className="font-medium text-ink">Vuelto {formatCurrency(change)}</span>}
                    {!cashSessionId && <span className="w-full text-warn-ink sm:w-auto">Sin caja abierta: el efectivo va a Caja General.</span>}
                  </div>
                )}
              </div>
            ))}
            {parts.length < 4 && (
              <Btn size="sm" className="self-start" onClick={() => setParts([...parts, { key: Date.now(), method: parts.some((x) => x.method === 'YAPE') ? 'CASH' : 'YAPE', amount: '', reference: '' }])}>
                <Plus />Otro medio de pago
              </Btn>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-table font-medium text-ink">Se aplica a</span>
            <div className="max-h-60 divide-y divide-line overflow-y-auto rounded-ctl border border-line">
              {sales.map((s) => {
                const on = !selected || selected.has(s.id);
                const applied = preview.get(s.id) ?? 0;
                const partial = s.creditAmount < s.totalAmount - 0.009;
                return (
                  <label key={s.id} className={cn('flex cursor-pointer items-center justify-between gap-3 px-3 py-2', on ? '' : 'opacity-60')}>
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Check checked={on} onChange={() => toggle(s.id)} label={`Incluir ${s.saleNumber}`} />
                      <span className="min-w-0">
                        <span className="block text-table"><span className="font-mono text-meta">{s.saleNumber}</span> · debe <strong className="whitespace-nowrap tabular-nums">{formatCurrency(s.outstanding)}</strong></span>
                        <span className="block text-meta text-ink-muted">{formatDateTime(s.createdAt)}{partial ? ` · venta ${formatCurrency(s.totalAmount)}` : ''}</span>
                      </span>
                    </span>
                    {on && (
                      <span className={cn('shrink-0 text-meta font-medium tabular-nums',
                        applied >= s.outstanding - 0.009 ? 'text-ok-ink' : applied > 0 ? 'text-warn-ink' : 'text-ink-muted')}>
                        {applied >= s.outstanding - 0.009 ? 'Queda pagada' : applied > 0 ? `Abona ${formatCurrency(applied)}` : 'Sigue igual'}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </div>

          <Field label="Notas (opcional)"><input className={fieldCls} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Observaciones…" /></Field>

          <div className="flex flex-col gap-1 rounded-ctl bg-surface-2 px-3 py-2.5 text-table">
            <div className="flex justify-between"><span>Abono</span><span className="font-semibold tabular-nums">{formatCurrency(total)}</span></div>
            {commission > 0 && <div className="flex justify-between text-ink-muted"><span>Comisión tarjeta</span><span className="tabular-nums">{formatCurrency(commission)}</span></div>}
            <div className="flex justify-between"><span>Queda debiendo</span>
              <span className="font-semibold tabular-nums text-bad-ink">{formatCurrency(Math.max(0, r2((st?.totals.outstanding ?? 0) - total)))}</span></div>
            {error && <p className="text-meta text-bad-ink">{error}</p>}
          </div>

          <label className="flex items-center justify-between gap-3 text-table">
            <span>Imprimir recibo al cobrar</span>
            <Toggle on={autoPrint} onChange={setAutoPrint} label="Imprimir recibo al cobrar" />
          </label>
        </div>
      )}
    </Modal>
  );
}

/* ─── Anular un abono ───────────────────────────────────────────────────── */
export function VoidDebtPaymentModal({ customer, payment, onClose }: { customer: Customer; payment: DebtPaymentGroup; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const mutation = useMutation({
    mutationFn: () => api.post(`/customers/${customer.id}/debt-payments/${payment.groupId}/void`, { reason: reason.trim() }),
    onSuccess: () => {
      invalidateDebt(queryClient, customer.id);
      toast.success(`Abono anulado. La deuda volvió a subir ${formatCurrency(payment.amount)}.`);
      onClose();
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} size="sm" title="Anular abono" description={`${formatCurrency(payment.amount)} · ${formatDateTime(payment.paidAt)}`}
      footer={<>
        <Btn onClick={onClose}>Cancelar</Btn>
        <Btn variant="danger" onClick={() => mutation.mutate()} loading={mutation.isPending} disabled={reason.trim().length < 3}>Anular abono</Btn>
      </>}>
      <div className="flex flex-col gap-3 text-table">
        <p>La deuda vuelve a las mismas compras ({payment.allocations.map((a) => a.saleNumber).filter(Boolean).join(', ')}) y el dinero se descuenta de donde entró:
          {' '}{payment.parts.map((p) => `${methodLabel(p.method)} ${formatCurrency(p.amount + p.commission)}`).join(' + ')}
          {' '}(de la caja si sigue abierta; si no, de Caja General).</p>
        <Field label="Motivo"><input className={fieldCls} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej.: se registró pero no pagó" /></Field>
      </div>
    </Modal>
  );
}
