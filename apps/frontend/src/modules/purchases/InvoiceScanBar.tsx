// Asociar los renglones de una boleta con los productos del sistema: se
// pistolea uno tras otro (o se busca por nombre) y salta solo al siguiente.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Camera, Check as CheckIcon, ScanBarcode } from 'lucide-react';
import { Btn, fieldCls } from '@/components/erp';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { CameraScanner, isCameraScanSupported } from '@/modules/pos/CameraScanner';
import { api } from '@/services/api';
import { cn, looksLikeScannedCode } from '@/lib/utils';
import type { Product } from './types';

export type ScanFeedback =
  | { kind: 'ok'; paper: string; name: string }
  | { kind: 'unknown'; code: string }
  | { kind: 'info'; text: string };

export function InvoiceScanBar({ inputRef, total, left, target, feedback, onScan, onCameraScan, onPick, onCreate }: {
  inputRef: React.RefObject<HTMLInputElement>;
  total: number; left: number;
  /** Renglón de la boleta que toca asociar ahora. */
  target: { text: string; detail: string } | null;
  feedback: ScanFeedback | null;
  onScan: (code: string) => void;
  onCameraScan: (code: string) => Promise<boolean>;
  onPick: (p: Product) => void;
  onCreate: (barcode?: string) => void;
}) {
  const [q, setQ] = useState('');
  const [camera, setCamera] = useState(false);
  const debounced = useDebouncedValue(q.trim(), 300);
  // Con pistola el cursor ya espera la lectura; en el celular no se abre el teclado.
  useEffect(() => { if (window.matchMedia('(pointer: fine)').matches) inputRef.current?.focus(); }, [inputRef]);

  const byName = q.trim().length >= 2 && !looksLikeScannedCode(q);
  const { data: results, isFetching } = useQuery({
    queryKey: ['products-search', debounced],
    queryFn: async () => (await api.get<{ data: Product[] }>('/products', { params: { q: debounced, limit: 20 } })).data.data,
    enabled: byName && debounced.length >= 2,
  });
  const list = byName && debounced === q.trim() ? results ?? [] : [];
  const pick = (p: Product) => { setQ(''); onPick(p); };

  return (<>
    <div className="sticky top-0 z-10 flex flex-col gap-2 rounded-srf bg-surface p-3 shadow-[0_0_0_1px_hsl(var(--brand)/0.45),0_6px_16px_-8px_hsl(var(--ink)/0.25)]">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-table text-ink-muted" aria-live="polite">
          {target ? <>Pistolea: <span className="font-medium text-ink">{target.text}</span> · {target.detail}</>
            : <span className="font-medium text-ok-ink">Todos los productos están asociados</span>}
        </p>
        <span className="shrink-0 text-meta tabular-nums text-ink-muted">{total - left} de {total}</span>
      </div>
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <ScanBarcode className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-muted" />
          <input ref={inputRef} className={cn(fieldCls, 'pl-8')} value={q} autoComplete="off"
            placeholder="Pistolea el código o escribe el nombre" aria-label="Pistolea el código o escribe el nombre"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              const value = e.currentTarget.value.trim();
              // Se limpia al instante: la pistola ya puede estar leyendo el siguiente.
              if (looksLikeScannedCode(value)) { setQ(''); onScan(value); } else if (target && list.length === 1) pick(list[0]);
            }} />
        </div>
        {isCameraScanSupported() && <Btn onClick={() => setCamera(true)} aria-label="Leer códigos con la cámara"><Camera /><span className="max-sm:hidden">Cámara</span></Btn>}
      </div>
      {byName ? (
        <div className="flex max-h-52 flex-col gap-1 overflow-y-auto">
          {!target && <p className="text-meta text-ink-muted">Para cambiar un producto, toca "Cambiar" en su renglón.</p>}
          {target && list.map((p) => (
            <button key={p.id} type="button" onClick={() => pick(p)}
              className="tap flex flex-wrap items-baseline justify-between gap-x-3 rounded-ctl px-2.5 py-1.5 text-left text-table text-ink shadow-[inset_0_0_0_1px_hsl(var(--line-strong))] hover:bg-brand/5">
              {p.name}<span className="font-mono text-meta text-ink-muted">{p.barcode ?? 'sin código'}</span>
            </button>
          ))}
          {target && !isFetching && debounced === q.trim() && results?.length === 0 && <p className="text-meta text-ink-muted">Ningún producto se llama así.</p>}
        </div>
      ) : feedback && (
        <div role="status" className="text-table">
          {feedback.kind === 'ok' && (
            <p className="flex items-start gap-1.5 text-ink"><CheckIcon className="mt-0.5 size-4 shrink-0 text-ok-ink" />
              <span><span className="font-medium">{feedback.name}</span> <span className="text-ink-muted">quedó en "{feedback.paper}"</span></span></p>
          )}
          {feedback.kind === 'info' && <p className="text-warn-ink">{feedback.text}</p>}
          {feedback.kind === 'unknown' && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-bad-ink">El código <span className="font-mono">{feedback.code}</span> no está en tu sistema.</p>
              {target && <Btn size="sm" onClick={() => onCreate(feedback.code)}>Crear producto con este código</Btn>}
            </div>
          )}
        </div>
      )}
    </div>
    {camera && (
      <CameraScanner onClose={() => setCamera(false)} onDetected={onCameraScan}
        summary={{ hint: target ? `Apunta al código de: ${target.text}` : 'Todos están asociados.', text: left > 0 ? `Faltan ${left} de ${total}` : 'Todos asociados' }} />
    )}
  </>);
}
