import { useEffect, useState } from 'react';
import { ArrowLeft, Minus, Plus } from 'lucide-react';
import { BareDialog } from '@/components/erp';
import { cn, formatCurrency } from '@/lib/utils';
import { ProductThumb } from './ProductThumb';
import { addPromo, pickerTotal, promoUnits, usePromoPickerStore } from './autoOffers';

/**
 * Selector de una promo a elegir (ej. 2 six pack de Mike's): el cajero reparte
 * las unidades entre los productos de la promo. Solo deja agregar cuando lo
 * elegido completa la promo (una o más veces).
 */
export function PromoPicker() {
  const { offer, prefill, convert } = usePromoPickerStore();
  const [qty, setQty] = useState<Record<string, number>>({});
  const [times, setTimes] = useState(1);

  useEffect(() => {
    if (!offer) return;
    const per = promoUnits(offer);
    const pre = prefill ?? {};
    const preTotal = Object.values(pre).reduce((s, n) => s + n, 0);
    setTimes(Math.max(1, Math.ceil(preTotal / per)));
    setQty(Object.fromEntries(offer.products.map((e) => [e.product.id, pre[e.product.id] ?? 0])));
  }, [offer, prefill]);

  if (!offer) return null;
  const close = () => usePromoPickerStore.setState({ offer: null, prefill: undefined, convert: undefined });
  const per = promoUnits(offer);
  const target = per * times;
  const chosen = Object.values(qty).reduce((s, n) => s + n, 0);
  const result = chosen === target ? pickerTotal(offer, qty) : null;
  const unitWord = offer.products.every((e) => e.product.isPack) ? 'paquetes' : 'unidades';

  const confirm = () => {
    if (!result) return;
    addPromo(offer, {
      convert,
      picks: offer.products.filter((e) => (qty[e.product.id] ?? 0) > 0).map((e) => ({ product: e.product, qty: qty[e.product.id] })),
    });
    close();
  };

  return (
    <BareDialog open onOpenChange={(o) => { if (!o) close(); }} title={offer.name} dismissOnBackdrop
      panelClassName="max-h-[88vh] w-full rounded-t-2xl pb-[env(safe-area-inset-bottom)] sm:max-w-md sm:rounded-2xl">
      <div className="flex items-center gap-1 border-b border-border/60 px-4 py-3">
        <button onClick={close} aria-label="Volver" className="-ml-2 flex h-10 w-10 items-center justify-center rounded-full hover:bg-muted">
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold">{offer.name}</h2>
          <p className="text-xs text-muted-foreground">Elige {target} {unitWord} entre estos productos</p>
        </div>
      </div>

      <div className="flex items-center justify-between px-4 py-2.5 text-sm">
        <span className="text-muted-foreground">Cuántas promos</span>
        <div className="flex items-center rounded-full bg-muted/80">
          <button onClick={() => setTimes((t) => Math.max(1, t - 1))} aria-label="Una promo menos"
            className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-background"><Minus className="h-4 w-4" /></button>
          <span className="w-8 text-center font-semibold tabular-nums">{times}</span>
          <button onClick={() => setTimes((t) => t + 1)} aria-label="Una promo más"
            className="flex h-9 w-9 items-center justify-center rounded-full text-primary hover:bg-background"><Plus className="h-4 w-4" /></button>
        </div>
      </div>

      <ul className="flex-1 divide-y divide-border/60 overflow-y-auto border-y border-border/60">
        {offer.products.map(({ product }) => {
          const q = qty[product.id] ?? 0;
          const set = (n: number) => setQty((v) => ({ ...v, [product.id]: Math.max(0, n) }));
          const full = chosen >= target;
          return (
            <li key={product.id} className="flex items-center gap-3 px-4 py-2.5">
              <ProductThumb name={product.name} imageUrl={product.imageUrl} className="h-11 w-11" />
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-sm font-medium leading-snug">{product.name}</p>
                <p className="text-xs text-muted-foreground tabular-nums">{formatCurrency(Number(product.salePrice))} normal · {product.currentStock > 0 ? `stock ${product.currentStock}` : 'sin stock en el sistema'}</p>
              </div>
              <div className="flex items-center rounded-full bg-muted/80">
                <button onClick={() => set(q - 1)} disabled={q === 0} aria-label={`Quitar ${product.name}`}
                  className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-background disabled:opacity-30"><Minus className="h-4 w-4" /></button>
                <span className="w-7 text-center text-sm font-semibold tabular-nums">{q}</span>
                <button onClick={() => set(q + 1)} disabled={full} aria-label={`Agregar ${product.name}`}
                  className="flex h-9 w-9 items-center justify-center rounded-full text-primary hover:bg-background disabled:opacity-30"><Plus className="h-4 w-4" /></button>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="space-y-2 px-4 py-3">
        <p className={cn('text-center text-sm tabular-nums', result ? 'font-semibold text-ok-ink' : 'text-muted-foreground')}>
          {chosen} de {target} {unitWord}{result ? ` · ${formatCurrency(result.total)}` : ''}
        </p>
        <button onClick={confirm} disabled={!result}
          className="h-12 w-full rounded-xl bg-primary text-base font-semibold text-primary-foreground active:scale-[0.99] disabled:opacity-40">
          Agregar a la venta
        </button>
      </div>
    </BareDialog>
  );
}
