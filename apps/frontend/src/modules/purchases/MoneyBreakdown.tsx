// Desglose de una compra (subtotal, IGV, percepción, total, pagado) y si
// cuadra con lo que dice el papel.
import { formatCurrency, cn } from '@/lib/utils';

export function MoneyBreakdown({ rows, check }: {
  /** null = el comprobante no lo indica. */
  rows: Array<[label: string, amount: number | null]>;
  check?: { label: string; value: number; expected: number; tolerance?: number };
}) {
  const diff = check ? Math.round((check.value - check.expected) * 100) / 100 : 0;
  const ok = Math.abs(diff) <= (check?.tolerance ?? 0.05);
  return (
    <div className="overflow-hidden rounded-srf shadow-[0_0_0_1px_hsl(var(--line))]">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 p-3 sm:flex sm:flex-wrap sm:gap-x-8">
        {rows.map(([label, amount]) => (
          <div key={label} className="min-w-0">
            <dt className="text-meta text-ink-muted">{label}</dt>
            <dd className={cn('tabular-nums', amount === null ? 'text-table text-ink-muted' : 'text-body font-semibold text-ink')}>
              {amount === null ? 'No indica' : formatCurrency(amount)}
            </dd>
          </div>
        ))}
      </dl>
      {check && (
        <p role="status" className={cn('px-3 py-2 text-table font-medium', ok ? 'bg-ok/[0.08] text-ok-ink' : 'bg-bad/[0.08] text-bad-ink')}>
          {ok ? 'Cuadra' : `No cuadra: ${diff > 0 ? 'sobran' : 'faltan'} ${formatCurrency(Math.abs(diff))}`}
          <span className="font-normal"> · {check.label} {formatCurrency(check.label === 'Total del papel' ? check.expected : check.value)}</span>
        </p>
      )}
    </div>
  );
}
