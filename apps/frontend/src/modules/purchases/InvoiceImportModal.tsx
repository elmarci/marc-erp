// Factura electrónica (XML) → compra. Reconoce proveedor y productos; lo que
// no conoce lo pregunta una vez y queda recordado al registrar la compra.
import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check as CheckIcon, Plus, ScanBarcode } from 'lucide-react';
import { toast } from 'sonner';
import { Btn, EmptyState, Field, Modal, fieldCls, invalidCls } from '@/components/erp';
import { api, getErrorMessage } from '@/services/api';
import { useAuthStore } from '@/stores/authStore';
import { cn, formatCurrency } from '@/lib/utils';
import type { InvoiceXml, InvoiceXmlLine } from './invoiceXml';
import { guessPhotoUnits, mergeLines, newLine, supplierCode, unitLabel, type DirectLine } from './lineMath';
import { InvoiceScanBar, type ScanFeedback } from './InvoiceScanBar';
import { MoneyBreakdown } from './MoneyBreakdown';
import { findByCode } from './purchaseLines';
import { QuickProductModal } from './QuickProductModal';
import { DOC_TYPE_LABELS, isValidRuc } from './SupplierDocuments';
import type { Product, Supplier } from './types';
import { okFeedback, errFeedback } from '@/modules/pos/scanHelpers';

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
interface Choice { product?: MatchedProduct | null; units?: string; skip?: boolean; quantity?: string; cost?: string; total?: string }

export interface ImportedInvoice { supplierId: string; invoice: InvoiceXml; lines: DirectLine[] }

const fromProduct = (p: Product): MatchedProduct => ({
  id: p.id, name: p.name, barcode: p.barcode ?? null, isBulk: !!p.isBulk, bulkUnit: p.bulkUnit ?? null, trackExpiry: !!p.trackExpiry,
  costPrice: Number(p.costPrice), packSize: p.packSize ?? null, lastPrice: null, unitsPerPack: null,
});

export function InvoiceImportModal({ invoice, suppliers, onClose, onImport }: {
  invoice: InvoiceXml; suppliers: Supplier[]; onClose: () => void; onImport: (r: ImportedInvoice) => void;
}) {
  const queryClient = useQueryClient();
  const canCreateSupplier = useAuthStore((s) => s.hasMinRole('SUPERVISOR'));
  const [pickedSupplier, setPickedSupplier] = useState('');
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const [creating, setCreating] = useState<{ row: number; barcode?: string } | null>(null);
  // Renglón que tocó la persona para asociarlo; si no, va al primero que falta.
  const [pinned, setPinned] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<ScanFeedback | null>(null);
  const scanRef = useRef<HTMLInputElement>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  // De una foto se puede leer mal un número: se corrige aquí mismo.
  const fromPhoto = !!invoice.photos;
  const word = invoice.docType === 'FACTURA' ? 'factura' : invoice.docType === 'BOLETA' ? 'boleta' : 'compra';

  const { data: match, isError, error, refetch } = useQuery({
    queryKey: ['match-invoice', invoice.supplierRuc, invoice.docSeries, invoice.docNumber, pickedSupplier],
    queryFn: async () => (await api.post<{ data: MatchResult }>('/purchases/match-invoice', {
      supplierId: pickedSupplier || undefined, ruc: invoice.supplierRuc.slice(0, 15),
      docSeries: invoice.docSeries.slice(0, 10), docNumber: invoice.docNumber.slice(0, 20),
      lines: invoice.lines.map((l) => ({ sku: supplierCode(l), barcode: l.barcode?.slice(0, 200), description: l.description.slice(0, 1000) })),
    })).data.data,
    placeholderData: (prev) => prev,
    gcTime: 0, retry: 1,
  });

  const createSupplier = useMutation({
    mutationFn: () => api.post<{ data: Supplier }>('/suppliers', { businessName: invoice.supplierName || invoice.supplierRuc, taxId: invoice.supplierRuc || undefined }),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ['suppliers-all'] });
      setPickedSupplier(res.data.data.id);
      toast.success('Proveedor creado.');
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const rows = useMemo(() => invoice.lines.map((read, i) => {
    const m = match?.lines[i];
    const c = choices[i] ?? {};
    const line = { ...read, quantity: c.quantity !== undefined ? Number(c.quantity) || 0 : read.quantity, total: c.total !== undefined ? Number(c.total) || 0 : read.total };
    const product = c.product !== undefined ? c.product : m?.product ?? null;
    const guess = product ? guessPhotoUnits(line, line.quantity > 0 ? line.total / line.quantity : 0, product) : null;
    const units = c.units ?? (guess?.units ? String(guess.units) : '');
    const unitsNum = Number(units) || 0;
    return {
      line, product, units, unitsNum, skip: !!c.skip, suggestions: m?.suggestions ?? [], askHint: guess?.units === null ? guess.ask : undefined,
      costInput: c.cost ?? (line.quantity > 0 ? String(Number((line.total / line.quantity).toFixed(4))) : ''),
      quantityInput: c.quantity ?? String(read.quantity), totalInput: c.total ?? String(Number(read.total.toFixed(2))),
      done: !!c.skip || (!!product && unitsNum > 0 && line.quantity > 0 && (line.isBonus || line.total > 0)),
    };
  }), [invoice, match, choices]);

  const setChoice = (i: number, patch: Choice) => setChoices((v) => ({ ...v, [i]: { ...v[i], ...patch } }));
  const pending = rows.filter((r) => !r.done).length;
  const toLink = rows.filter((r) => !r.skip && !r.product).length;
  const firstToLink = rows.findIndex((r) => !r.skip && !r.product);
  const active = pinned ?? (firstToLink >= 0 ? firstToLink : null);

  // Las lecturas llegan seguidas: cada una decide con lo último, no con lo
  // que había cuando empezó.
  const live = useRef({ rows, pinned, active });
  live.current = { rows, pinned, active };
  const focusScan = () => { if (window.matchMedia('(pointer: fine)').matches) scanRef.current?.focus(); };

  const link = (i: number, product: MatchedProduct) => {
    setChoice(i, { product, units: undefined, skip: false });
    setPinned(null);
    live.current = { ...live.current, pinned: null, rows: live.current.rows.map((r, n) => (n === i ? { ...r, product } : r)) };
    const next = live.current.rows.findIndex((r) => !r.skip && !r.product);
    live.current.active = next >= 0 ? next : null;
    setFeedback({ kind: 'ok', paper: invoice.lines[i].description, name: product.name });
    focusScan();
  };

  /** Producto pistoleado: ¿a qué renglón va? true si se asoció. */
  const linkScanned = (product: MatchedProduct): boolean => {
    const { rows: now, pinned: picked, active: current } = live.current;
    let target = picked;
    if (target === null) {
      const open = now.map((r, n) => ({ r, n })).filter(({ r }) => !r.skip && !r.product);
      const likely = open.filter(({ r }) => r.suggestions.some((s) => s.id === product.id)).map(({ n }) => n);
      const already = now.find((r) => !r.skip && r.product?.id === product.id);
      if (current !== null && likely.includes(current)) target = current;
      else if (likely.length === 1) target = likely[0];
      else if (already) {
        setFeedback({ kind: 'info', text: `${product.name} ya está asociado a "${already.line.description}". Si también es otro renglón, toca ese renglón y vuelve a pistolear.` });
        return false;
      } else target = current;
    }
    if (target === null) {
      setFeedback({ kind: 'info', text: 'Ya están todos asociados. Para cambiar uno, toca "Cambiar" en ese renglón y pistolea.' });
      return false;
    }
    link(target, product);
    return true;
  };

  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const scanCode = (code: string): Promise<boolean> => {
    const job = queue.current.then(async () => {
      try {
        const p = await findByCode(code);
        if (p) return linkScanned(fromProduct(p));
        setFeedback({ kind: 'unknown', code });
      } catch (err) { setFeedback({ kind: 'info', text: `No se pudo buscar el código ${code}: ${getErrorMessage(err)}` }); }
      return false;
    });
    queue.current = job;
    return job;
  };
  const scan = (code: string) => { void scanCode(code).then((ok) => (ok ? okFeedback() : errFeedback())); };

  // Si el cursor quedó en un número y se pistolea, el código no debe quedar
  // escrito como cantidad o costo: se deshace y se toma como lectura.
  const beforeEdit = useRef(choices);
  const onNumberKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    const digits = e.currentTarget.value.match(/\d{8,}$/)?.[0];
    if (!digits) { focusScan(); return; }
    e.preventDefault();
    setChoices(beforeEdit.current);
    scan(digits.slice(-13));
    focusScan();
  };
  const numberProps = { onKeyDown: onNumberKey, onFocus: (e: React.FocusEvent<HTMLInputElement>) => { beforeEdit.current = choices; e.currentTarget.select(); } };
  const recognized = rows.filter((r) => r.done && !r.skip).length;
  const skippedTotal = rows.reduce((s, r) => s + (r.skip ? r.line.total : 0), 0);
  const readSum = rows.reduce((s, r) => s + r.line.total, 0);
  const sumOff = fromPhoto && Math.abs(readSum - invoice.payable) > 0.05 + 0.01 * rows.length;
  const supplier = match?.supplier ?? null;
  // Solo se puede enlazar a un proveedor que aún no tiene RUC: así no se
  // cambia por error el RUC de otro.
  const linkable = invoice.supplierRuc ? suppliers.filter((s) => !isValidRuc(s.taxId)) : suppliers;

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
      title={`${DOC_TYPE_LABELS[invoice.docType] ?? 'Comprobante'} ${[invoice.docSeries, invoice.docNumber].filter(Boolean).join('-')}`}
      description={`${invoice.supplierName || 'Proveedor'} · RUC ${invoice.supplierRuc || 'sin dato'} · ${formatCurrency(invoice.payable)}`}
      footer={<>
        <span className="mr-auto text-table text-ink-muted">
          {pending > 0 ? <>Faltan <span className="font-medium text-ink">{pending}</span> por completar</>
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
          {match.duplicateOf && <Notice tone="bad">Esta {word} ya está registrada en la compra {match.duplicateOf}.</Notice>}
          {invoice.warnings.map((w) => <Notice key={w}>{w}</Notice>)}
          {sumOff && <Notice>Los importes no cuadran con el total: falta un renglón o hay un número mal leído. Corrígelo abajo mirando el papel.</Notice>}
          {skippedTotal > 0 && <Notice>Lo que marcaste como "No registrar" suma {formatCurrency(skippedTotal)}: la compra saldrá por menos que la {word}.</Notice>}
          {invoice.photos && (
            <div className="flex flex-wrap items-center gap-3">
              {invoice.photos.map((url, i) => (
                <button key={url} type="button" onClick={() => setZoom(url)} aria-label={`Ampliar foto ${i + 1}`} className="overflow-hidden rounded-srf shadow-[0_0_0_1px_hsl(var(--line-strong))]">
                  <img src={url} alt="" className="h-20 w-16 object-cover" />
                </button>
              ))}
              <p className="min-w-0 flex-1 text-table text-ink-muted">Compara con el papel: cantidad × costo unitario = total.</p>
            </div>
          )}

          {!supplier && (
            <div className="flex flex-col gap-2 rounded-srf bg-surface-2 p-3 shadow-[0_0_0_1px_hsl(var(--line))]">
              <p className="text-table text-ink">{invoice.supplierRuc ? `Ningún proveedor tiene el RUC ${invoice.supplierRuc}.` : `¿De qué proveedor es esta ${word}?`}</p>
              <div className="flex flex-wrap items-end gap-2">
                {linkable.length > 0 && (
                  <Field label={invoice.supplierRuc ? 'Es uno que ya tengo (sin RUC)' : 'Proveedor'} className="min-w-[220px] flex-1">
                    <select className={fieldCls} value={pickedSupplier} onChange={(e) => setPickedSupplier(e.target.value)}>
                      <option value="">Elegir proveedor</option>
                      {linkable.map((s) => <option key={s.id} value={s.id}>{s.businessName}</option>)}
                    </select>
                  </Field>
                )}
                {canCreateSupplier
                  ? <Btn loading={createSupplier.isPending} onClick={() => createSupplier.mutate()}><Plus />Crear proveedor</Btn>
                  : <p className="pb-2 text-meta text-ink-muted">Si es nuevo, pide a un supervisor que lo cree.</p>}
              </div>
            </div>
          )}

          <MoneyBreakdown rows={[
            ['Subtotal', invoice.igv !== null ? invoice.payable - invoice.igv : null],
            ['IGV', invoice.igv],
            ['Percepción', invoice.perception > 0 ? invoice.perception : 0],
            [`Total de la ${word}`, invoice.payable + invoice.perception],
          ]} check={{ label: 'Suma de los productos', value: readSum, expected: invoice.payable, tolerance: 0.05 + 0.01 * rows.length }} />

          <InvoiceScanBar inputRef={scanRef} total={rows.length} left={toLink}
            target={active !== null ? { text: rows[active].line.description, detail: `${rows[active].line.quantity} ${unitLabel(rows[active].line.unitCode)}` } : null}
            feedback={feedback} onScan={scan} onCameraScan={scanCode}
            onPick={(p) => { if (active !== null) link(active, fromProduct(p)); }}
            onCreate={(barcode) => { if (active !== null) setCreating({ row: active, barcode }); }} />

          <div className="divide-y divide-line rounded-srf shadow-[0_0_0_1px_hsl(var(--line))]">
            {rows.map((r, i) => (
              <div key={i} aria-current={i === active || undefined}
                className={cn('grid gap-2 px-3 py-3 md:grid-cols-2 md:gap-4', r.skip && 'opacity-60', i === active && 'bg-brand/5 shadow-[inset_3px_0_0_hsl(var(--brand))]')}>
                <div className="min-w-0">
                  {r.skip ? (
                    <div className="flex items-start justify-between gap-2 text-table text-ink-muted">
                      <span>{r.line.description}<span className="block text-meta">No se registra</span></span>
                      <LinkBtn onClick={() => setChoice(i, { skip: false })}>Deshacer</LinkBtn>
                    </div>
                  ) : r.product ? (
                    <div className="flex items-start gap-2">
                      <CheckIcon className="mt-0.5 size-4 shrink-0 text-ok-ink" />
                      <div className="min-w-0 flex-1">
                        <p className="text-table font-medium text-ink">{r.product.name}</p>
                        <p className="text-meta text-ink-muted">{r.product.barcode ? <span className="font-mono text-ink">{r.product.barcode}</span> : 'Sin código de barras'}</p>
                        <p className="mt-0.5 text-meta text-ink-muted">En la {word}: {r.line.description}{r.line.sku && ` · Cód. ${r.line.sku}`}</p>
                      </div>
                      <LinkBtn onClick={() => { setChoice(i, { product: null, units: undefined }); setPinned(i); focusScan(); }}>Cambiar</LinkBtn>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <button type="button" className="text-left" onClick={() => { setPinned(i); focusScan(); }}>
                        <span className="flex items-center gap-1.5 text-meta font-medium text-warn-ink"><ScanBarcode className="size-4 shrink-0" />{i === active ? 'Pistolea este producto' : 'Falta asociar: toca para pistolearlo'}</span>
                        <span className="block text-table text-ink">{r.line.description}</span>
                      </button>
                      {r.suggestions.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <p className="text-meta text-ink-muted">¿Es alguno de estos?</p>
                          {r.suggestions.map((p) => (
                            <button key={p.id} type="button" onClick={() => link(i, p)}
                              className="tap flex flex-wrap items-baseline justify-between gap-x-3 rounded-ctl bg-surface px-2.5 py-1.5 text-left text-table text-ink shadow-[inset_0_0_0_1px_hsl(var(--line-strong))] hover:bg-brand/5">
                              {p.name}{p.barcode && <span className="font-mono text-meta text-ink-muted">{p.barcode}</span>}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="flex gap-4">
                        <LinkBtn onClick={() => setCreating({ row: i })}>Crear producto</LinkBtn>
                        <LinkBtn onClick={() => { setChoice(i, { skip: true }); setPinned(null); }}>No registrar</LinkBtn>
                      </div>
                    </div>
                  )}
                  {r.line.unsure && !r.skip && <p className="mt-1 text-meta font-medium text-warn-ink">Se leyó con duda: compáralo con el papel.</p>}
                </div>
                <div className="flex min-w-0 flex-col gap-2">
                  {fromPhoto && !r.skip ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-meta text-ink-muted md:gap-2">
                      <input {...numberProps} type="number" min={0} step="any" inputMode="decimal" value={r.quantityInput} aria-label={`Cantidad de ${r.line.description}`}
                        onChange={(e) => setChoice(i, { quantity: e.target.value, cost: undefined })}
                        className={cn(fieldCls, 'h-8 w-16 text-right tabular-nums md:w-20', !(r.line.quantity > 0) && invalidCls)} />
                      {unitLabel(r.line.unitCode)}
                      {r.line.isBonus ? <span>· Bonificación</span> : <>
                        <span aria-hidden>×</span>
                        <input {...numberProps} type="number" min={0} step="any" inputMode="decimal" value={r.costInput} aria-label={`Costo unitario de ${r.line.description}`}
                          onChange={(e) => setChoice(i, { cost: e.target.value, total: String(Number((r.line.quantity * (Number(e.target.value) || 0)).toFixed(2))) })}
                          className={cn(fieldCls, 'h-8 w-20 text-right tabular-nums md:w-24', !(r.line.total > 0) && invalidCls)} />
                        <span>= S/</span>
                        <input {...numberProps} type="number" min={0} step="any" inputMode="decimal" value={r.totalInput} aria-label={`Importe de ${r.line.description}`}
                          onChange={(e) => setChoice(i, { total: e.target.value, cost: undefined })}
                          className={cn(fieldCls, 'h-8 w-20 text-right tabular-nums md:w-24', !(r.line.total > 0) && invalidCls)} />
                      </>}
                    </div>
                  ) : (
                    <p className="text-meta tabular-nums text-ink-muted">
                      {r.line.quantity} {unitLabel(r.line.unitCode)} {r.line.isBonus ? '· Bonificación' : `× S/ ${Number((r.line.total / r.line.quantity).toFixed(4))} = ${formatCurrency(r.line.total)}`}
                    </p>
                  )}
                  {!r.skip && r.product && (
                    <div>
                      <label className="flex flex-wrap items-center gap-2 text-meta text-ink-muted">
                        Cada una trae
                        <input {...numberProps} type="number" min={1} inputMode="numeric" value={r.units} aria-label={`Unidades por cada una de ${r.product.name}`}
                          onChange={(e) => setChoice(i, { units: e.target.value })}
                          className={cn(fieldCls, 'h-8 w-20 text-right tabular-nums', !(r.unitsNum > 0) && invalidCls)} />
                        {r.product.isBulk ? r.product.bulkUnit : 'und'}
                        {r.unitsNum > 0 && r.line.quantity > 0 && <span className="tabular-nums">
                          · entran {(r.line.quantity * r.unitsNum).toLocaleString('es-PE', { maximumFractionDigits: 3 })}
                          {!r.line.isBonus && ` × S/ ${(r.line.total / (r.line.quantity * r.unitsNum)).toFixed(4)} = ${formatCurrency(r.line.total)}`}
                        </span>}
                      </label>
                      {!(r.unitsNum > 0) && (
                        <p className="mt-1 text-meta text-bad-ink">
                          Parece que viene en caja: escribe cuántas unidades trae.
                          {r.askHint && <> Por el precio serían unas <LinkBtn onClick={() => setChoice(i, { units: String(r.askHint) })}>{r.askHint}</LinkBtn>.</>}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {zoom && (
        <Modal open onOpenChange={(v) => { if (!v) setZoom(null); }} size="xl" title="Foto de la boleta" description="Desliza para ver los detalles.">
          <div className="overflow-auto"><img src={zoom} alt="Foto de la boleta" className="w-full max-w-none max-md:w-[180%]" /></div>
        </Modal>
      )}
      {creating !== null && (
        <QuickProductModal initialName={invoice.lines[creating.row].description}
          initialBarcode={creating.barcode ?? (/^\d{8,13}$/.test(invoice.lines[creating.row].barcode ?? '') ? invoice.lines[creating.row].barcode! : '')}
          onClose={() => setCreating(null)}
          onCreated={(p) => { link(creating.row, fromProduct(p)); setCreating(null); }} />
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
    supplierSku: supplierCode(x) || undefined,
  };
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
