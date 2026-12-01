// Por cobrar: todos los clientes que deben fiado, de mayor a menor deuda,
// con la antigüedad de su compra pendiente más vieja.
import { useQuery } from '@tanstack/react-query';
import { HandCoins } from 'lucide-react';
import { EmptyState, StatusBadge, tableCls, tdCls, thCls } from '@/components/erp';
import { api } from '@/services/api';
import { cn, formatCurrency, formatDate } from '@/lib/utils';

export interface Receivable {
  customerId: string; name: string; phone: string | null; outstanding: number; storedBalance: number; creditLimit: number;
  sales: number; oldest: string; latest: string; lastPaymentAt: string | null;
}

const daysSince = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);

export function ReceivablesTable({ search, onOpen }: { search: string; onOpen: (customerId: string) => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ['receivables'],
    queryFn: async () => (await api.get<{ data: Receivable[]; total: number }>('/customers/receivables')).data,
  });
  const q = search.trim().toLowerCase();
  const rows = (data?.data ?? []).filter((r) => !q || r.name.toLowerCase().includes(q) || (r.phone ?? '').includes(q));

  if (isLoading) return <div className="py-12 text-center text-table text-ink-muted">Cargando…</div>;
  if (rows.length === 0) return <EmptyState icon={HandCoins} title={q ? 'Nadie con deuda coincide con la búsqueda.' : 'Ningún cliente debe fiado.'} />;

  return (
    <>
      <div className="flex items-baseline justify-between gap-3 border-b border-line px-4 py-3">
        <span className="text-table text-ink-muted">{rows.length} cliente{rows.length !== 1 ? 's' : ''} con fiado pendiente</span>
        <span className="text-table">Total por cobrar <strong className="text-section tabular-nums text-bad-ink">{formatCurrency(q ? rows.reduce((s, r) => s + r.outstanding, 0) : data!.total)}</strong></span>
      </div>
      <div className="overflow-x-auto">
        <table className={tableCls}>
          <thead><tr>
            <th className={thCls}>Cliente</th>
            <th className={cn(thCls, 'hidden sm:table-cell')}>Teléfono</th>
            <th className={cn(thCls, 'hidden md:table-cell text-right')}>Compras</th>
            <th className={thCls}>Debe desde</th>
            <th className={cn(thCls, 'hidden lg:table-cell')}>Último abono</th>
            <th className={cn(thCls, 'text-right')}>Debe</th>
          </tr></thead>
          <tbody>
            {rows.map((r) => {
              const days = daysSince(r.oldest);
              const over = r.creditLimit > 0 && r.outstanding > r.creditLimit + 0.009;
              return (
                <tr key={r.customerId} tabIndex={0} onClick={() => onOpen(r.customerId)}
                  onKeyDown={(e) => { if (e.key === 'Enter') onOpen(r.customerId); }}
                  className="cursor-pointer hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none">
                  <td className={cn(tdCls, 'font-medium')}>{r.name}</td>
                  <td className={cn(tdCls, 'hidden tabular-nums text-ink-muted sm:table-cell')}>{r.phone ?? '—'}</td>
                  <td className={cn(tdCls, 'hidden text-right tabular-nums text-ink-muted md:table-cell')}>{r.sales}</td>
                  <td className={tdCls}>
                    <span className="tabular-nums">{formatDate(r.oldest)}</span>{' '}
                    <StatusBadge tone={days > 30 ? 'bad' : days > 15 ? 'warn' : 'muted'}>{days} d</StatusBadge>
                  </td>
                  <td className={cn(tdCls, 'hidden text-ink-muted lg:table-cell')}>{r.lastPaymentAt ? formatDate(r.lastPaymentAt) : 'Nunca'}</td>
                  <td className={cn(tdCls, 'text-right')}>
                    <span className="font-semibold tabular-nums text-bad-ink">{formatCurrency(r.outstanding)}</span>
                    {over && <span className="block text-meta text-warn-ink">pasa su límite</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
