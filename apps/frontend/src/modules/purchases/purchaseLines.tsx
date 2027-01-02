// Piezas del formulario "Registrar compra": línea de producto, catálogo del
// proveedor y manejo del foco con el lector de código de barras.
import { useEffect, useRef, useState } from 'react';
import { BookOpen, ChevronDown, ChevronUp, X } from 'lucide-react';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { api, getErrorMessage } from '@/services/api';
import { looksLikeScannedCode } from '@/lib/utils';
import { errFeedback, okFeedback } from '@/modules/pos/scanHelpers';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/ui/money-input';
import { Field, Segmented, StatusBadge, fieldCls, invalidCls } from '@/components/erp';
import { cn } from '@/lib/utils';
import { costField, effQty, effUnitCost, priceChange, setPackMode, type DirectLine } from './lineMath';
import { Product, SupplierCatalogItem } from './types';

export type { DirectLine };

/* ─── Catálogo del proveedor (opcional, colapsado) ─────────────────────── */
// Antes se mostraba completo encima del formulario y, con proveedores de
// 100+ productos, había que bajar mucho para llegar a "Agregar productos".
// Ahora es un acceso plegado: se abre solo si se quiere consultar.
export function SupplierCatalogPicker({ catalog, onPick }: {
  catalog: SupplierCatalogItem[];
  onPick: (item: SupplierCatalogItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  if (catalog.length === 0) return null;
  const q = filter.trim().toLowerCase();
  const shown = q ? catalog.filter(c => c.product.name.toLowerCase().includes(q)) : catalog;
  return (
    <div className="rounded-srf border">
      <button type="button" onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-body hover:bg-ink/[0.03] rounded-srf">
        <span className="flex items-center gap-2 font-medium">
          <BookOpen className="h-4 w-4 text-ink-muted" />
          {open ? 'Ocultar catálogo del proveedor' : 'Ver catálogo del proveedor'}
          <span className="text-meta font-normal text-ink-muted">({catalog.length})</span>
        </span>
        {open ? <ChevronUp className="h-4 w-4 text-ink-muted" /> : <ChevronDown className="h-4 w-4 text-ink-muted" />}
      </button>
      {open && (
        <div className="border-t p-3 space-y-2">
          {catalog.length > 12 && (
            <Input placeholder="Filtrar catálogo..." value={filter} onChange={e => setFilter(e.target.value)} className="h-8" />
          )}
          <div className="flex flex-wrap gap-1.5 max-h-48 overflow-y-auto">
            {shown.map(c => (
              <button key={c.productId} type="button" onClick={() => onPick(c)}
                className="rounded-full border px-3 py-1 text-meta hover:border-brand hover:bg-brand/5 transition-colors">
                {c.product.name} · S/ {c.price.toFixed(2)}
              </button>
            ))}
            {shown.length === 0 && <p className="text-meta text-ink-muted">Sin coincidencias.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

// Lleva el foco al campo "Cantidad" de la línea recién agregada (que queda
// arriba de la lista). Enter en Cantidad pasa a Costo y Enter en Costo
// vuelve al buscador, listo para escanear el siguiente producto.
export function useLineFocus() {
  const searchRef = useRef<HTMLInputElement>(null);
  const qtyRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const costRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [focusId, setFocusId] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!focusId) return;
    const el = qtyRefs.current[focusId.id];
    if (el) { el.focus(); el.select(); }
  }, [focusId]);
  const focusLine = (id: string) => setFocusId({ id });
  const onQtyEnter = (id: string) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const cost = costRefs.current[id];
    if (cost && !cost.disabled) { cost.focus(); cost.select(); } else searchRef.current?.focus();
  };
  const onCostEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    searchRef.current?.focus();
  };
  return { searchRef, qtyRefs, costRefs, focusLine, onQtyEnter, onCostEnter };
}

/* ─── Modo de pistoleo ─────────────────────────────────────────────────── */
// "Ir a cantidad": cada lectura lleva el foco a Cantidad de ese producto.
// "Pistoleo continuo": el foco se queda en el buscador y cada lectura suma
// al producto, para pistolear todo seguido (lector inalámbrico) y editar
// cantidades al final. Se recuerda en este equipo.
export type ScanMode = 'qty' | 'continuous';
const SCAN_MODE_KEY = 'marc.compras.modoPistoleo';

export function useScanMode() {
  const [mode, setModeState] = useState<ScanMode>(() => {
    try { return localStorage.getItem(SCAN_MODE_KEY) === 'continuous' ? 'continuous' : 'qty'; } catch { return 'qty'; }
  });
  const setMode = (m: ScanMode) => {
    setModeState(m);
    try { localStorage.setItem(SCAN_MODE_KEY, m); } catch { /* sin almacenamiento: solo esta vez */ }
  };
  return [mode, setMode] as const;
}

export function ScanModePicker({ mode, onChange }: { mode: ScanMode; onChange: (m: ScanMode) => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Segmented size="sm" ariaLabel="Al pistolear" value={mode} onChange={onChange}
        options={[['qty', 'Ir a cantidad'], ['continuous', 'Pistoleo continuo']]} />
      <span className="text-meta text-ink-muted">
        {mode === 'continuous'
          ? 'Cada lectura suma 1 (o el paquete completo). Edita cantidades al final.'
          : 'Cada lectura te lleva a la cantidad de ese producto.'}
      </span>
    </div>
  );
}

export type ScannedProduct = Product & { packSize?: number | null; matchedPack?: boolean };

/** Unidades que suma una lectura: el paquete completo si se leyó su código. */
export const scanUnits = (p: ScannedProduct) => (p.matchedPack && p.packSize && p.packSize > 1 ? p.packSize : 1);

// Lector de códigos en el buscador: al dar Enter limpia el campo al instante
// (así la siguiente lectura no se mezcla con la anterior) y procesa las
// lecturas una por una, en orden, aunque lleguen muy seguidas. Quien recibe
// el producto NO debe volver a limpiar el buscador: el lector ya puede estar
// escribiendo el código siguiente y se perderían dígitos.
export function useBarcodeScan(
  clearSearch: () => void, onProduct: (p: ScannedProduct) => void, mode: ScanMode,
  /** Código que no está en el catálogo. Sin esto, se avisa con un mensaje. */
  onUnknown?: (code: string) => void,
) {
  const onProductRef = useRef(onProduct);
  onProductRef.current = onProduct;
  const onUnknownRef = useRef(onUnknown);
  onUnknownRef.current = onUnknown;
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  /** Busca un código y entrega el producto. true si se encontró. */
  const scanCode = (code: string): Promise<boolean> => {
    const job = chain.current.then(async () => {
      try {
        const product = await findByCode(code);
        if (product) { onProductRef.current(product); return true; }
        if (onUnknownRef.current) onUnknownRef.current(code);
        else toast.error(`No se encontró ningún producto con código ${code}.`);
      } catch (err) {
        // Sin conexión no es lo mismo que "no existe": no ofrecer crearlo.
        toast.error(`No se pudo buscar el código ${code}: ${getErrorMessage(err)}`);
      }
      return false;
    });
    chain.current = job;
    return job;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    const value = e.currentTarget.value.trim();
    if (!looksLikeScannedCode(value)) return;
    e.preventDefault();
    clearSearch();
    void scanCode(value).then((ok) => { if (!ok) errFeedback(); else if (mode === 'continuous') okFeedback(); });
  };
  return { handleKeyDown, scanCode };
}

export async function findByCode(code: string): Promise<ScannedProduct | null> {
  // UPC-A (12) y EAN-13 con 0 adelante son el mismo código.
  const variants = /^\d{12}$/.test(code) ? [code, `0${code}`] : /^0\d{12}$/.test(code) ? [code, code.slice(1)] : [code];
  for (const v of variants) {
    try {
      return (await api.get<{ data: ScannedProduct }>(`/products/barcode/${encodeURIComponent(v)}`)).data.data;
    } catch (err) {
      if (!isAxiosError(err) || err.response?.status !== 404) throw err;
    }
  }
  return null;
}

export function DirectLineRow({ line: l, includeTax, lastPrice, onChange, onRemove, qtyRef, costRef, onQtyKeyDown, onCostKeyDown }: {
  line: DirectLine; includeTax: boolean;
  /** Último precio por unidad de este proveedor, para avisar si cambió. */
  lastPrice: number | null;
  onChange: (patch: Partial<DirectLine>) => void; onRemove: () => void;
  qtyRef: (el: HTMLInputElement | null) => void; costRef: (el: HTMLInputElement | null) => void;
  onQtyKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void; onCostKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const perPackRef = useRef<HTMLInputElement>(null);
  const qty = effQty(l);
  const unitCost = effUnitCost(l);
  const change = l.isBonus ? null : priceChange(l.paidUnitCost ?? unitCost, lastPrice);
  const unit = l.isBulk ? l.bulkUnit ?? '' : 'und';
  const setCost = (by: 'unit' | 'pack' | 'total', value: string) =>
    onChange({ costBy: by, costTouched: true, paidUnitCost: undefined, ...(by === 'unit' ? { unitCost: value } : by === 'pack' ? { packCost: value } : { totalCost: value }) });
  const withTax = includeTax ? ' con IGV' : '';
  const totalField = (
    <Field label="Total" className={l.useBulkEntry ? undefined : 'col-span-2 sm:col-span-1'}>
      <MoneyInput size="sm" min={0} value={costField(l, 'total')} disabled={l.isBonus} aria-label={`Total de ${l.name}`}
        onKeyDown={onCostKeyDown} onChange={e => setCost('total', e.target.value)} />
    </Field>
  );

  return (
    <div className={cn('flex flex-col gap-2 px-3 py-2.5', l.isBonus && 'bg-ok/[0.06]')}>
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 text-body font-medium text-ink">{l.name}</span>
        <button type="button" aria-label={`Quitar ${l.name}`} onClick={onRemove}
          className="tap -my-1 grid size-8 shrink-0 place-items-center rounded-ctl text-ink-muted hover:bg-ink/[0.06] hover:text-ink">
          <X className="size-4" />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented size="sm" ariaLabel={`Cómo viene ${l.name}`} value={l.useBulkEntry ? 'pack' : 'unit'}
          onChange={v => onChange(setPackMode(l, v === 'pack'))}
          options={l.isBulk ? [['unit', `Por ${l.bulkUnit || 'unidad'}`], ['pack', 'Por sacos']] : [['unit', 'Por unidad'], ['pack', 'Por cajas']]} />
        <Segmented size="sm" ariaLabel={`Tipo de línea de ${l.name}`} value={l.isBonus ? 'bonus' : 'buy'}
          onChange={v => onChange({ isBonus: v === 'bonus' })}
          options={[['buy', 'Compra'], ['bonus', 'Bonificación']]} />
        {l.isBulk && <StatusBadge tone="neutral">Granel · {l.bulkUnit}</StatusBadge>}
      </div>

      {l.useBulkEntry ? (
        <>
          <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-4">
            <Field label={l.isBulk ? 'N° de sacos' : 'N° de cajas'}>
              <input ref={qtyRef} type="number" min={0} className={fieldCls} value={l.sacks}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !(Number(l.weightPerSack) > 0)) { e.preventDefault(); perPackRef.current?.focus(); return; }
                  onQtyKeyDown(e);
                }}
                onChange={e => onChange({ sacks: e.target.value })} />
            </Field>
            <Field label={l.isBulk ? `Trae cada uno (${l.bulkUnit})` : 'Unidades por caja'}>
              <input ref={perPackRef} type="number" min={0} step={l.isBulk ? 0.01 : 1} value={l.weightPerSack}
                className={cn(fieldCls, !(Number(l.weightPerSack) > 0) && invalidCls)} onKeyDown={onQtyKeyDown}
                onChange={e => onChange({ weightPerSack: e.target.value })} />
            </Field>
            <Field label={`Costo por ${l.isBulk ? 'saco' : 'caja'}${withTax}`}>
              <MoneyInput ref={costRef} size="sm" min={0} value={costField(l, 'pack')} disabled={l.isBonus}
                onKeyDown={onCostKeyDown} onChange={e => setCost('pack', e.target.value)} />
            </Field>
            {totalField}
          </div>
          {qty > 0 && (
            <p className="text-meta tabular-nums text-ink-muted">
              Entran {qty.toLocaleString('es-PE', { maximumFractionDigits: 3 })} {unit}{!l.isBonus && ` × S/ ${unitCost.toFixed(4)} = S/ ${(qty * unitCost).toFixed(2)}`}
            </p>
          )}
        </>
      ) : (
        <div className="grid grid-cols-2 items-end gap-2 sm:max-w-[520px] sm:grid-cols-3">
          <Field label={`Cantidad${l.isBulk ? ` (${l.bulkUnit})` : ''}`}>
            <input ref={qtyRef} type="number" min={0} step={l.isBulk ? 0.01 : 1}
              className={fieldCls} value={l.quantity}
              onKeyDown={onQtyKeyDown}
              onChange={e => onChange({ quantity: e.target.value })} />
          </Field>
          <Field label={`Costo c/u${withTax}`}>
            <MoneyInput ref={costRef} size="sm" min={0} value={costField(l, 'unit')} disabled={l.isBonus}
              onKeyDown={onCostKeyDown} onChange={e => setCost('unit', e.target.value)} />
          </Field>
          {totalField}
        </div>
      )}

      {change && lastPrice && (
        <p className={cn('text-meta tabular-nums', change.up ? 'font-medium text-bad-ink' : 'text-ok-ink')}>
          {change.up ? 'Subió' : 'Bajó'} {change.pct}%: la última vez costó S/ {lastPrice.toFixed(4).replace(/0{1,2}$/, '')} cada {l.isBulk ? unit : 'unidad'}.
        </p>
      )}

      {l.trackExpiry && (
        <div className="grid grid-cols-2 items-start gap-2 sm:grid-cols-[180px_1fr]">
          <Field label="Vence" required error={!l.expiryDate ? 'Obligatorio' : undefined}>
            <input type="date" value={l.expiryDate} onChange={e => onChange({ expiryDate: e.target.value })}
              className={cn(fieldCls, !l.expiryDate && invalidCls)} />
          </Field>
          <Field label="N° de lote">
            <input value={l.batchNumber} placeholder="Opcional" className={fieldCls}
              onChange={e => onChange({ batchNumber: e.target.value })} />
          </Field>
        </div>
      )}
    </div>
  );
}
