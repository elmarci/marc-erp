// Factura electrónica (XML) → compra. Reconoce proveedor y productos; lo que
// no conoce lo pregunta una vez y queda recordado al registrar la compra.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check as CheckIcon, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Btn, EmptyState, Field, Modal, fieldCls, invalidCls } from '@/components/erp';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { api, getErrorMessage } from '@/services/api';
import { useAuthStore } from '@/stores/authStore';
import { cn, formatCurrency } from '@/lib/utils';
import type { InvoiceXml, InvoiceXmlLine } from './invoiceXml';
import { guessUnits, mergeLines, newLine, unitLabel, type DirectLine } from './lineMath';
import { QuickProductModal } from './QuickProductModal';
import { isValidRuc } from './SupplierDocuments';
import type { Product, Supplier } from './types';

interface MatchedProduct {
  id: string; name: string; barcode: string | null; isBulk: boolean; bulkUnit: string | null; trackExpiry: boolean;
  costPrice: number; packSize: number | null; lastPrice: number | null; unitsPerPack: number | null;
}
interface MatchResult {
  supplier: { id: string; businessName: string; taxId: string | null } | null;
  duplicateOf: string | null;
  lines: Array<{ matchedBy: 'sku' | 'barcode' | null; product: MatchedProduct | null; suggestions: MatchedProduct[] }>;
}
/** Lo que decidió la persona en un renglón (encima de lo reconocido). */
interface Choice { product?: MatchedProduct | null; units?: string; skip?: boolean }

export interface ImportedInvoice { supplierId: string; invoice: InvoiceXml; lines: DirectLine[] }

const fromProduct = (p: Product): MatchedProduct => ({
  id: p.id, name: p.name, barcode: p.barcode, isBulk: !!p.isBulk, bulkUnit: p.bulkUnit ?? null, trackExpiry: !!p.trackExpiry,
  costPrice: Number(p.costPrice), packSize: p.packSize ?? null, lastPrice: null, unitsPerPack: null,
});

export function InvoiceImportModal({ invoice, suppliers, onClose, onImport }: {
  invoice: InvoiceXml; suppliers: Supplier[]; onClose: () => void; onImport: (r: ImportedInvoice) => void;
}) {
  const queryClient = useQueryClient();
  const canCreateSupplier = useAuthStore((s) => s.hasMinRole('SUPERVISOR'));
  const [pickedSupplier, setPickedSupplier] = useState('');
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const [creating, setCreating] = useState<number | null>(null);

  const { data: match, isError, error, refetch } = useQuery({
    queryKey: ['match-invoice', invoice.supplierRuc, invoice.docSeries, invoice.docNumber, pickedSupplier],
    queryFn: async () => (await api.post<{ data: MatchResult }>('/purchases/match-invoice', {
      supplierId: pickedSupplier || undefined, ruc: invoice.supplierRuc.slice(0, 15),
      docSeries: invoice.docSeries.slice(0, 10), docNumber: invoice.docNumber.slice(0, 20),
      lines: invoice.lines.map((l) => ({ sku: l.sku?.slice(0, 200), barcode: l.barcode?.slice(0, 200), description: l.description.slice(0, 1000) })),
    })).data.data,
    placeholderData: (prev) => prev,
    gcTime: 0, retry: 1,
  });

  const createSupplier = useMutation({
    mutationFn: () => api.post<{ data: Supplier }>('/suppliers', { businessName: invoice.supplierName || invoice.supplierRuc, taxId: invoice.supplierRuc }),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ['suppliers-all'] });
      setPickedSupplier(res.data.data.id);
      toast.success('Proveedor creado.');
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const rows = useMemo(() => invoice.lines.map((line, i) => {
    const m = match?.lines[i];
    const c = choices[i] ?? {};
    const product = c.product !== undefined ? c.product : m?.product ?? null;
    const guess = product ? guessUnits(line.unitCode, line.total / line.quantity, product) : null;
    const units = c.units ?? (guess?.units ? String(guess.units) : '');
    const unitsNum = Number(units) || 0;
    return {
      line, product, units, unitsNum, skip: !!c.skip, suggestions: m?.suggestions ?? [], askHint: guess?.units === null ? guess.ask : undefined,
      done: !!c.skip || (!!product && unitsNum > 0),
    };
  }), [invoice, match, choices]);

  const setChoice = (i: number, patch: Choice) => setChoices((v) => ({ ...v, [i]: { ...v[i], ...patch } }));
  const pending = rows.filter((r) => !r.done).length;
  const recognized = rows.filter((r) => r.done && !r.skip).length;
  const skippedTotal = rows.reduce((s, r) => s + (r.skip ? r.line.total : 0), 0);
  const supplier = match?.supplier ?? null;
  // Solo se puede enlazar a un proveedor que aún no tiene RUC: así no se
  // cambia por error el RUC de otro.
  const withoutRuc = suppliers.filter((s) => !isValidRuc(s.taxId));

  const finish = () => {
    if (!supplier) return;
    const byProduct = new Map<string, DirectLine>();
    for (const r of rows) {
      if (r.skip || !r.product) continue;
      const line = toDirectLine(r.line, r.product, r.unitsNum);
      const prev = byProduct.get(r.product.id);
      byProduct.set(r.product.id, prev ? mergeLines(prev, line) : line);
    }
    onImport({ supplierId: supplier.id, invoice, lines: [...byProduct.values()] });
  };

  return (
    <Modal open onOpenChange={(v) => { if (!v) onClose(); }} size="xl" keepOpen
      title={`${invoice.docType === 'BOLETA' ? 'Boleta' : 'Factura'} ${invoice.docSeries}-${invoice.docNumber}`}
      description={`${invoice.supplierName || 'Proveedor'} · RUC ${invoice.supplierRuc || 'sin dato'} · ${formatCurrency(invoice.payable)}`}
      footer={<>
        <span className="mr-auto text-table text-ink-muted">
          {pending > 0 ? <>Faltan <span className="font-medium text-ink">{pending}</span> por identificar</>
            : `${recognized} ${recognized === 1 ? 'renglón listo' : 'renglones listos'}`}
        </span>
        <Btn onClick={onClose}>Cancelar</Btn>
        <Btn variant="primary" disabled={!supplier || pending > 0 || recognized === 0 || !!match?.duplicateOf} onClick={finish}>Pasar a la compra</Btn>
      </>}
    >
      {isError ? (
        <EmptyState title={getErrorMessage(error)} action={<Btn size="sm" onClick={() => refetch()}>Reintentar</Btn>} />
      ) : !match ? (
        <p className="py-10 text-center text-table text-ink-muted">Buscando los productos en tu catálogo…</p>
      ) : (
        <div className="flex flex-col gap-4">
          {match.duplicateOf && <Notice tone="bad">Esta factura ya está registrada en la compra {match.duplicateOf}.</Notice>}
          {invoice.warnings.map((w) => <Notice key={w}>{w}</Notice>)}
          {skippedTotal > 0 && <Notice>Lo que marcaste como "No registrar" suma {formatCurrency(skippedTotal)}: la compra saldrá por menos que la factura.</Notice>}

          {!supplier && (
            <div className="flex flex-col gap-2 rounded-srf bg-surface-2 p-3 shadow-[0_0_0_1px_hsl(var(--line))]">
              <p className="text-table text-ink">Ningún proveedor tiene el RUC {invoice.supplierRuc}.</p>
              <div className="flex flex-wrap items-end gap-2">
                {withoutRuc.length > 0 && (
                  <Field label="Es uno que ya tengo (sin RUC)" className="min-w-[220px] flex-1">
                    <select className={fieldCls} value={pickedSupplier} onChange={(e) => setPickedSupplier(e.target.value)}>
                      <option value="">Elegir proveedor</option>
                      {withoutRuc.map((s) => <option key={s.id} value={s.id}>{s.businessName}</option>)}
                    </select>
                  </Field>
                )}
                {canCreateSupplier
                  ? <Btn loading={createSupplier.isPending} onClick={() => createSupplier.mutate()}><Plus />Crear proveedor</Btn>
                  : <p className="pb-2 text-meta text-ink-muted">Si es nuevo, pide a un supervisor que lo cree.</p>}
              </div>
            </div>
          )}

          <div className="divide-y divide-line rounded-srf shadow-[0_0_0_1px_hsl(var(--line))]">
            {rows.map((r, i) => (
              <div key={i} className={cn('grid gap-2 px-3 py-3 md:grid-cols-2 md:gap-4', r.skip && 'opacity-60')}>
                <div className="min-w-0">
                  <p className="text-table font-medium text-ink">{r.line.description}</p>
                  <p className="text-meta tabular-nums text-ink-muted">
                    {r.line.quantity} {unitLabel(r.line.unitCode)} · {r.line.isBonus ? 'Bonificación' : formatCurrency(r.line.total)}
                    {r.line.sku && ` · Cód. ${r.line.sku}`}
                  </p>
                </div>
                <div className="min-w-0">
                  {r.skip ? (
                    <div className="flex items-center justify-between gap-2 text-table text-ink-muted">
                      No se registra
                      <LinkBtn onClick={() => setChoice(i, { skip: false })}>Deshacer</LinkBtn>
                    </div>
                  ) : r.product ? (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-start justify-between gap-2">
                        <span className="flex min-w-0 items-start gap-1.5 text-table font-medium text-ink">
                          <CheckIcon className="mt-0.5 size-4 shrink-0 text-ok-ink" />{r.product.name}
                        </span>
                        <LinkBtn onClick={() => setChoice(i, { product: null, units: undefined })}>Cambiar</LinkBtn>
                      </div>
                      <label className="flex flex-wrap items-center gap-2 text-meta text-ink-muted">
                        Cada una trae
                        <input type="number" min={1} inputMode="numeric" value={r.units} aria-label={`Unidades por cada una de ${r.product.name}`}
                          onChange={(e) => setChoice(i, { units: e.target.value })}
                          className={cn(fieldCls, 'h-8 w-20 text-right tabular-nums', !(r.unitsNum > 0) && invalidCls)} />
                        {r.product.isBulk ? r.product.bulkUnit : 'und'}
                        {r.unitsNum > 0 && <span className="tabular-nums">
                          = {(r.line.quantity * r.unitsNum).toLocaleString('es-PE', { maximumFractionDigits: 3 })}
                          {!r.line.isBonus && ` a S/ ${(r.line.total / (r.line.quantity * r.unitsNum)).toFixed(4)}`}
                        </span>}
                      </label>
                      {!(r.unitsNum > 0) && (
                        <p className="text-meta text-bad-ink">
                          Parece que viene en caja: escribe cuántas unidades trae.
                          {r.askHint && <> Por el precio serían unas <LinkBtn onClick={() => setChoice(i, { units: String(r.askHint) })}>{r.askHint}</LinkBtn>.</>}
                        </p>
                      )}
                    </div>
                  ) : (
                    <Chooser suggestions={r.suggestions} onPick={(p) => setChoice(i, { product: p, units: undefined })}
                      onCreate={() => setCreating(i)} onSkip={() => setChoice(i, { skip: true })} />
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {creating !== null && (
        <QuickProductModal initialName={invoice.lines[creating].description}
          initialBarcode={/^\d{8,13}$/.test(invoice.lines[creating].barcode ?? '') ? invoice.lines[creating].barcode! : ''}
          onClose={() => setCreating(null)}
          onCreated={(p) => { setChoice(creating, { product: fromProduct(p), units: undefined }); setCreating(null); }} />
      )}
    </Modal>
  );
}

function toDirectLine(x: InvoiceXmlLine, p: MatchedProduct, units: number): DirectLine {
  const base = newLine(p, { cost: p.lastPrice ?? p.costPrice, unitsPerPack: p.unitsPerPack });
  const byPack = units > 1;
  return {
    ...base, isBonus: x.isBonus, useBulkEntry: byPack,
    quantity: String(x.quantity * units), sacks: byPack ? String(x.quantity) : '', weightPerSack: byPack ? String(units) : '',
    costBy: 'total', totalCost: String(Number(x.total.toFixed(4))), costTouched: true,
    supplierSku: x.sku?.slice(0, 60) || undefined,
  };
}

function Chooser({ suggestions, onPick, onCreate, onSkip }: {
  suggestions: MatchedProduct[]; onPick: (p: MatchedProduct) => void; onCreate: () => void; onSkip: () => void;
}) {
  const [q, setQ] = useState('');
  const debounced = useDebouncedValue(q, 300);
  const { data: results, isFetching } = useQuery({
    queryKey: ['products-search', debounced],
    queryFn: async () => (await api.get<{ data: Product[] }>('/products', { params: { q: debounced, limit: 20 } })).data.data,
    enabled: debounced.trim().length >= 2,
  });
  const searching = q.trim().length >= 2;
  const list = searching ? (results ?? []).map(fromProduct) : suggestions;
  return (
    <div className="flex flex-col gap-2">
      {!searching && suggestions.length > 0 && <p className="text-meta text-ink-muted">¿Es alguno de estos?</p>}
      {list.length > 0 && (
        <div className="flex max-h-44 flex-col gap-1 overflow-y-auto">
          {list.map((p) => (
            <button key={p.id} type="button" onClick={() => onPick(p)}
              className="tap rounded-ctl px-2.5 py-1.5 text-left text-table text-ink shadow-[inset_0_0_0_1px_hsl(var(--line-strong))] hover:bg-brand/5">
              {p.name}
            </button>
          ))}
        </div>
      )}
      {searching && !isFetching && results?.length === 0 && <p className="text-meta text-ink-muted">Sin resultados.</p>}
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-muted" />
        <input className={cn(fieldCls, 'pl-8')} placeholder="Buscar en tu catálogo" aria-label="Buscar en tu catálogo"
          value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="flex gap-4"><LinkBtn onClick={onCreate}>Crear producto</LinkBtn><LinkBtn onClick={onSkip}>No registrar</LinkBtn></div>
    </div>
  );
}

function LinkBtn({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} className="shrink-0 text-meta font-medium text-brand hover:underline">{children}</button>;
}

function Notice({ tone = 'warn', children }: { tone?: 'warn' | 'bad'; children: React.ReactNode }) {
  return (
    <p className={cn('rounded-srf bg-surface p-3 text-table text-ink',
      tone === 'bad' ? 'shadow-[inset_3px_0_0_hsl(var(--bad)),0_0_0_1px_hsl(var(--line))]' : 'shadow-[inset_3px_0_0_hsl(var(--warn)),0_0_0_1px_hsl(var(--line))]')}>
      {children}
    </p>
  );
}
