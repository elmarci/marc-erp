// POS / Tarjeta (Izipay): cuánto se cobró con tarjeta, cuánto se quedó Izipay
// de comisión y cuánto es del negocio. También la corrección retroactiva de
// los cobros con tarjeta de antes de existir esta cuenta.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Btn, Modal, Segmented, surfaceCls, tableCls, tdCls, thCls } from '@/components/erp';
import { api, getErrorMessage } from '@/services/api';
import { useAuthStore } from '@/stores/authStore';
import { cn, formatCurrency, formatDateTime, todayLimaDateString } from '@/lib/utils';
import type { CardBackfillPreview, CardSummary } from './types';

type Range = 'month' | 'all';

export function CardPanel() {
  const [range, setRange] = useState<Range>('month');
  const [showFix, setShowFix] = useState(false);
  const { hasMinRole } = useAuthStore();
  const from = `${todayLimaDateString().slice(0, 7)}-01`;

  const { data: summary } = useQuery({
    queryKey: ['treasury-card-summary', range],
    queryFn: async () => (await api.get<{ data: CardSummary }>('/treasury/card/summary', {
      params: range === 'month' ? { dateFrom: from } : {},
    })).data.data,
  });
  const { data: pending } = useQuery({
    queryKey: ['treasury-card-backfill'],
    queryFn: async () => (await api.get<{ data: CardBackfillPreview }>('/treasury/card/backfill')).data.data,
  });

  const cells: Array<[string, number | undefined, string, string?]> = [
    ['Cobrado con tarjeta', summary?.charged, 'Lo que pagaron los clientes (venta + comisión)'],
    ['Comisión Izipay', summary ? -summary.commission : undefined, 'Lo que se queda Izipay', 'text-ink-muted'],
    ['Es tuyo', summary?.net, 'Llega a tu cuenta del banco', 'text-ok-ink'],
    ['Salió de la cuenta', summary ? -summary.out : undefined, 'Traspasos, pagos con tarjeta'],
  ];

  return (
    <div className="flex flex-col gap-3 px-3 pt-3">
      {pending && pending.totals.count > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-srf bg-surface px-3 py-2.5 text-table shadow-[inset_3px_0_0_hsl(var(--warn)),0_0_0_1px_hsl(var(--line))]">
          <span className="size-1.5 shrink-0 rounded-full bg-warn" aria-hidden />
          <span className="min-w-0 flex-1 text-ink">
            Hay <span className="font-medium">{pending.totals.count}</span> cobro{pending.totals.count !== 1 ? 's' : ''} con tarjeta de antes que no están en esta cuenta
            {' '}(<span className="font-medium tabular-nums">{formatCurrency(pending.totals.gross)}</span>).
          </span>
          <Btn size="sm" variant="primary" onClick={() => setShowFix(true)}>Revisar y corregir</Btn>
        </div>
      )}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <span className="text-meta text-ink-muted">Débito y crédito juntos. La comisión se descuenta al momento, así el saldo es solo lo tuyo.</span>
        <Segmented className="self-start shrink-0" value={range} onChange={setRange} ariaLabel="Periodo" options={[['month', 'Este mes'], ['all', 'Todo']]} />
      </div>
      <div className={cn('grid grid-cols-2 gap-px overflow-hidden bg-line lg:grid-cols-4', surfaceCls)}>
        {cells.map(([label, v, hint, tone]) => (
          <div key={label} className="flex flex-col gap-0.5 bg-surface px-4 py-3">
            <div className="text-meta text-ink-muted">{label}</div>
            <div className={cn('text-body font-semibold tabular-nums text-ink', tone)}>{v === undefined ? '…' : formatCurrency(v)}</div>
            <div className="text-meta text-ink-muted">{hint}</div>
          </div>
        ))}
      </div>

      {showFix && pending && <BackfillModal preview={pending} canApply={hasMinRole('ADMIN')} onClose={() => setShowFix(false)} />}
    </div>
  );
}

const KIND_LABEL = { SESSION: 'Ventas POS', SALE: 'Venta', DEBT: 'Fiado' } as const;

function BackfillModal({ preview, canApply, onClose }: { preview: CardBackfillPreview; canApply: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const t = preview.totals;
  const mutation = useMutation({
    mutationFn: () => api.post('/treasury/card/backfill'),
    onSuccess: () => {
      ['treasury-balance', 'treasury-movements', 'treasury-card-summary', 'treasury-card-backfill']
        .forEach((key) => queryClient.invalidateQueries({ queryKey: [key] }));
      toast.success('Cobros con tarjeta cargados en POS / Tarjeta.');
      onClose();
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  return (
    <Modal open onOpenChange={(o) => !o && onClose()} size="lg" title="Corregir cobros con tarjeta anteriores"
      description="Cada cobro entra a POS / Tarjeta con su fecha real y la comisión aparte. Lo que entró a Efectivo por error sale hoy de Efectivo."
      footer={<>
        <Btn onClick={onClose}>Cancelar</Btn>
        <Btn variant="primary" disabled={!canApply} loading={mutation.isPending} onClick={() => mutation.mutate()}>
          {canApply ? 'Aplicar corrección' : 'Solo un administrador puede aplicarla'}
        </Btn>
      </>}>
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 text-table sm:grid-cols-4">
          {([
            ['Cobrado', t.gross], ['Comisión', -t.commission], ['Es tuyo', t.net], ['Sale de Efectivo', -t.fromCash],
          ] as const).map(([l, v]) => (
            <div key={l} className="rounded-ctl bg-surface-2 px-3 py-2">
              <div className="text-meta text-ink-muted">{l}</div>
              <div className="font-semibold tabular-nums text-ink">{formatCurrency(v)}</div>
            </div>
          ))}
        </div>
        <div className="-mx-5 max-h-[50vh] overflow-y-auto">
          <table className={tableCls}>
            <thead><tr>
              <th className={cn(thCls, 'pl-5')}>Fecha</th><th className={thCls}>Detalle</th>
              <th className={cn(thCls, 'text-right')}>Cobrado</th>
              <th className={cn(thCls, 'hidden text-right sm:table-cell')}>Comisión</th>
              <th className={cn(thCls, 'pr-5 text-right')}>Es tuyo</th>
            </tr></thead>
            <tbody>
              {preview.items.map((i) => (
                <tr key={`${i.kind}-${i.id}`}>
                  <td className={cn(tdCls, 'whitespace-nowrap pl-5 tabular-nums text-ink-muted')}>{formatDateTime(i.date)}</td>
                  <td className={cn(tdCls, 'py-1.5')}>
                    <div>{i.label}</div>
                    <div className="text-meta text-ink-muted">
                      {KIND_LABEL[i.kind]}{i.wrongCashMovementId ? ' · había entrado como efectivo' : ''}
                    </div>
                  </td>
                  <td className={cn(tdCls, 'text-right tabular-nums')}>{formatCurrency(i.gross)}</td>
                  <td className={cn(tdCls, 'hidden text-right tabular-nums text-ink-muted sm:table-cell')}>{formatCurrency(i.commission)}</td>
                  <td className={cn(tdCls, 'pr-5 text-right font-medium tabular-nums')}>{formatCurrency(i.net)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Modal>
  );
}
