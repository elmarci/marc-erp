import { useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { create } from 'zustand';
import { toast } from 'sonner';
import { api } from '@/services/api';
import { usePosStore, type PromoLine } from '@/stores/posStore';
import { formatCurrency } from '@/lib/utils';
import { presentForOffer, packLineFields, type PackInfo } from './packSale';
import { allocate, isGroupPromo, promoCount, promoTotal, unitsPerPromo, type PromoDef } from './promoMath';

export interface OfferProduct {
  id: string; name: string; salePrice: number; barcode: string | null; currentStock: number;
  imageUrl: string | null; isBulk: boolean; bulkUnit: string | null; isPack?: boolean; category: { name: string };
}

export interface Offer {
  id: string; name: string; type: string; value: number;
  valueType: 'PERCENTAGE' | 'FIXED' | null;
  buyQuantity: number | null; getQuantity: number | null;
  isActive: boolean; storeBadge: string | null; priority?: number; section?: string | null;
  startDate?: string; endDate?: string | null;
  startTime?: string | null; endTime?: string | null; daysOfWeek?: number[];
  products: Array<{ quantity?: number; asPack?: boolean; product: OfferProduct & PackInfo }>;
}

interface HappyHourPromo {
  id: string; name: string; value: number; valueType: 'PERCENTAGE' | 'FIXED' | null;
  priority: number;
  products: Array<{ product: { id: string; salePrice: number } }>;
}

/** Precio rebajado que se aplica solo al vender el producto por unidad. */
export interface AutoDeal { effectivePrice: number; label: string }

const round2 = (n: number) => Math.round(n * 100) / 100;

// Misma regla que el backend para la Hora feliz (hora Lima, UTC-5 fijo):
// dentro de fechas, del día de la semana y del horario, si los tiene.
function isLiveNow(o: Offer): boolean {
  const lima = new Date(Date.now() - 5 * 60 * 60 * 1000);
  const hhmm = lima.toISOString().slice(11, 16);
  const today = Date.UTC(lima.getUTCFullYear(), lima.getUTCMonth(), lima.getUTCDate());
  if (o.startDate && new Date(o.startDate).getTime() > lima.getTime()) return false;
  if (o.endDate && new Date(o.endDate).getTime() < today) return false;
  if (o.daysOfWeek?.length && !o.daysOfWeek.includes(lima.getUTCDay())) return false;
  if (o.startTime && hhmm < o.startTime) return false;
  if (o.endTime && hhmm > o.endTime) return false;
  return true;
}

/** Etiqueta corta de la oferta: "20% OFF", "Lleva 3 paga 2", "Combo S/ 4.30"… */
export function offerTag(o: Offer): string {
  switch (o.type) {
    case 'PERCENTAGE_DISCOUNT': return `${Number(o.value)}% OFF`;
    case 'FIXED_DISCOUNT': return `S/ ${Number(o.value).toFixed(2)} menos`;
    case 'BUY_X_GET_Y': return `Lleva ${o.getQuantity ?? 3} paga ${o.buyQuantity ?? 2}`;
    case 'BUNDLE_PRICE': return `${o.getQuantity ?? '?'} x ${formatCurrency(Number(o.value))}`;
    case 'COMBO': return `Combo ${formatCurrency(Number(o.value))}`;
    default: return o.storeBadge ?? 'Oferta';
  }
}

export function discountedPrice(o: Offer, price: number): number {
  if (o.type === 'PERCENTAGE_DISCOUNT') return round2(price * (1 - Number(o.value) / 100));
  if (o.type === 'FIXED_DISCOUNT') return Math.max(0, round2(price - Number(o.value)));
  return price;
}

/** Ofertas vigentes ahora mismo para el POS (descuentos, packs y combos). */
export function useLiveOffers() {
  return useQuery({
    queryKey: ['pos-offers'],
    queryFn: async () => (await api.get<{ data: Offer[] }>('/promotions?active=true&limit=100')).data.data,
    // Las promos sobre paquete/caja se presentan ya con el precio y el stock del
    // paquete (ver presentForOffer), así el resto del POS no distingue.
    select: (d) => d
      .filter((o) => o.isActive && o.type !== 'HAPPY_HOUR' && isLiveNow(o))
      .map((o) => ({ ...o, value: Number(o.value), products: o.products.map((e) => ({ ...e, product: presentForOffer(e.product, e.asPack) })) })),
    staleTime: 60000,
    refetchInterval: 5 * 60000,
  });
}

// Copia de los descuentos automáticos al alcance de código que no es un
// componente (el escáner en PosPage agrega productos fuera de la grilla).
export const useAutoDealsStore = create<{ deals: Record<string, AutoDeal> }>(() => ({ deals: {} }));

/**
 * Descuentos que se aplican solos al vender por unidad: la Hora feliz y las
 * ofertas de % o monto fijo vigentes. Si un producto tiene varias, gana el
 * precio más bajo. Los packs ("lleva 3 paga 2") y combos no se aplican solos:
 * se agregan desde el filtro Ofertas.
 */
export function useAutoOffers() {
  const { data: offers } = useLiveOffers();
  const { data: happyHours } = useQuery({
    queryKey: ['pos-happy-hours'],
    queryFn: async () => (await api.get<{ data: HappyHourPromo[] }>('/promotions/active-now')).data.data,
    refetchInterval: 60000,
    staleTime: 30000,
  });

  const { deals, tags } = useMemo(() => {
    const deals = new Map<string, AutoDeal>();
    const tags = new Map<string, string>();
    const offer = (id: string, d: AutoDeal) => {
      const cur = deals.get(id);
      if (!cur || d.effectivePrice < cur.effectivePrice) deals.set(id, d);
    };
    for (const promo of happyHours ?? []) {
      for (const { product } of promo.products) {
        const orig = Number(product.salePrice);
        const effectivePrice = promo.valueType === 'FIXED'
          ? Math.max(0, round2(orig - promo.value))
          : round2(orig * (1 - promo.value / 100));
        offer(product.id, { effectivePrice, label: 'Hora feliz' });
      }
    }
    for (const o of offers ?? []) {
      for (const { product, asPack } of o.products) {
        if (o.type === 'PERCENTAGE_DISCOUNT' || o.type === 'FIXED_DISCOUNT') {
          if (asPack) { tags.set(product.id, `${product.name.match(/\(([^)]+)\)$/)?.[1] ?? 'Paquete'} en oferta`); continue; }
          offer(product.id, { effectivePrice: discountedPrice(o, Number(product.salePrice)), label: offerTag(o) });
        } else if (!tags.has(product.id)) {
          tags.set(product.id, offerTag(o));
        }
      }
    }
    return { deals, tags };
  }, [offers, happyHours]);

  useEffect(() => {
    useAutoDealsStore.setState({ deals: Object.fromEntries(deals) });
  }, [deals]);

  return { deals, tags, offers: offers ?? [] };
}

/** Descuento por unidad que corresponde al producto, o 0. */
export function autoDiscountFor(productId: string, price: number): number {
  const d = useAutoDealsStore.getState().deals[productId];
  return d ? Math.max(0, round2(price - d.effectivePrice)) : 0;
}

/* ─── Agregar ofertas al carrito ─────────────────────────────────────────── */

type OfferEntry = Offer['products'][0];
type EffProduct = OfferEntry['product'];

const promoDef = (o: Offer): PromoDef => ({
  type: o.type, value: Number(o.value), buyQuantity: o.buyQuantity, getQuantity: o.getQuantity,
  products: o.products.map((e) => ({ productId: e.product.id, quantity: e.quantity ?? 1 })),
});

/**
 * fixed = no hay nada que elegir: un combo fijo (cada producto con su
 * cantidad) o un paquete de un solo producto. mix = paquete a elegir (2 six
 * pack de Mike's, sabores a gusto) o "lleva N paga M" entre varios productos.
 */
export function promoKind(o: Offer): 'fixed' | 'mix' | null {
  if (!isGroupPromo(o.type) || o.products.length === 0) return null;
  return o.type === 'COMBO' || o.products.length === 1 ? 'fixed' : 'mix';
}

/** "4 Pan francés + 1 Leche" (combo) o "2 Limón + 1 Fresa" (lo elegido). */
function detailOf(picks: Array<{ product: EffProduct; qty: number }>) {
  return picks.map(({ product, qty }) => `${qty > 1 ? `${qty} ` : ''}${product.name}`).join(' + ');
}

/** Lo que el combo fijo lleva UNA vez. */
function fixedPicks(o: Offer) {
  if (o.type === 'COMBO') return o.products.map((e) => ({ product: e.product, qty: e.quantity ?? 1 }));
  return [{ product: o.products[0].product, qty: unitsPerPromo(promoDef(o)) }];
}

// Stock libre de un producto para la promo: lo que hay menos lo que ya ocupan
// las demás líneas del carrito (sueltas, paquetes y otras promos).
function freeStock(product: EffProduct, exceptKey?: string) {
  const id = product.id;
  const used = usePosStore.getState().items
    .filter((i) => i.productId.split('#')[0] === id && i.promo?.key !== exceptKey)
    .reduce((s, i) => s + i.quantity * (i.sellAsPack ? (product.isPack ? 1 : (product.packSize ?? 1)) : (product.isPack ? 1 / (product.packSize ?? 1) : 1)), 0);
  return Math.floor(product.currentStock - used + 1e-9);
}

// Saca hasta `qty` unidades de la línea suelta del producto (si las hay): se
// usa al convertir lo que ya estaba en el carrito en una promo.
function takeFromPlainLine(product: { id: string; isPack?: boolean }, qty: number): number {
  const st = usePosStore.getState();
  const lineId = product.isPack ? packLineFields(product).productId : product.id;
  const line = st.items.find((i) => i.productId === lineId);
  if (!line || qty <= 0) return 0;
  const taken = Math.min(line.quantity, qty);
  st.updateQuantity(lineId, line.quantity - taken);
  return taken;
}

/**
 * Líneas de carrito de una promo armada: el precio de la promo se reparte al
 * céntimo entre lo elegido (promoMath.allocate), así la suma da EXACTO el
 * precio de la promo y el backend lo puede verificar.
 */
function buildPromoLines(o: Offer, picks: Array<{ product: EffProduct; qty: number }>, key: string, kind: 'fixed' | 'mix', short = new Set<string>()) {
  const def = promoDef(o);
  const raw = picks.filter((p) => p.qty > 0).map((p) => ({ productId: p.product.id, qty: p.qty, price: Number(p.product.salePrice), product: p.product }));
  const count = promoCount(def, raw);
  if (count === null) return null;
  const total = promoTotal(def, raw, count);
  const promo: PromoLine = { key, id: o.id, name: o.name, kind, count, total, detail: detailOf(picks.filter((p) => p.qty > 0)) };
  const lines = allocate(total, raw).map((l, idx) => {
    const ids = packLineFields(l.product);
    return {
      ...ids,
      productId: `${ids.productId}#promo-${key}${idx ? `-${idx}` : ''}`,
      name: l.product.name,
      barcode: l.product.barcode,
      quantity: l.qty,
      unitPrice: l.price,
      originalPrice: l.price,
      discountAmount: Math.round((l.price - l.unitPrice) * 100) / 100,
      discountPercent: 0,
      stock: l.qty,
      // Sin stock en el sistema pero sí en físico: se vende igual y el
      // inventario se ajusta solo al cobrar, como un producto normal.
      autoAdjust: short.has(l.product.id) || undefined,
      promo,
    };
  });
  return { lines, count, total };
}

// Productos de la promo que el sistema da por agotados (o no alcanzan). La
// promo se vende igual, como un producto normal: esas líneas van marcadas
// para ajuste automático de inventario al cobrar.
// convert = las unidades sueltas del carrito pasan a la promo, así que también cuentan como libres.
function shortStock(o: Offer, picks: Array<{ product: EffProduct; qty: number }>, exceptKey?: string, convert = false) {
  const short = new Set<string>();
  for (const { product, qty } of picks) {
    const lineId = product.isPack ? packLineFields(product).productId : product.id;
    const free = freeStock(product, exceptKey) + (convert ? Math.min(qty, usePosStore.getState().items.find((i) => i.productId === lineId)?.quantity ?? 0) : 0);
    if (qty > 0 && free < qty) short.add(product.id);
  }
  if (short.size) {
    const names = picks.filter((p) => short.has(p.product.id)).map((p) => p.product.name).join(', ');
    toast.warning(`${o.name}: ${names} sin stock en el sistema. Se vende igual y el inventario se ajusta al cobrar.`, { duration: 3000 });
  }
  return short;
}

// Para abrir el selector de una promo a elegir desde cualquier parte del POS.
export const usePromoPickerStore = create<{ offer: Offer | null; prefill?: Record<string, number>; convert?: boolean }>(() => ({ offer: null }));

/**
 * Agrega una promo armada. Combo fijo / paquete de un solo producto: entra
 * tal cual (si ya está en la venta, suma una vez más). Paquete a elegir: abre
 * el selector, salvo que ya vengan los productos elegidos (`picks`).
 */
export function addPromo(o: Offer, opts: { times?: number; picks?: Array<{ product: EffProduct; qty: number }>; convert?: boolean } = {}) {
  const kind = promoKind(o);
  if (!kind) return;
  const st = usePosStore.getState();
  if (kind === 'mix' && !opts.picks) {
    usePromoPickerStore.setState({ offer: o, prefill: undefined, convert: opts.convert });
    return;
  }
  let key: string;
  let picks: Array<{ product: EffProduct; qty: number }>;
  let added: Array<{ product: EffProduct; qty: number }>; // lo que se suma ahora
  if (kind === 'fixed') {
    key = `fx-${o.id}`;
    const current = st.items.find((i) => i.promo?.key === key)?.promo?.count ?? 0;
    const add = opts.times ?? 1;
    picks = fixedPicks(o).map((p) => ({ ...p, qty: p.qty * (current + add) }));
    added = fixedPicks(o).map((p) => ({ ...p, qty: p.qty * add }));
  } else {
    key = `mx-${o.id}-${Date.now().toString(36)}`;
    picks = added = opts.picks!;
  }
  const built = buildPromoLines(o, picks, key, kind, shortStock(o, picks, key, opts.convert));
  if (!built) { toast.error(`"${o.name}": la elección no completa la promo.`); return; }
  if (opts.convert) for (const p of added) takeFromPlainLine(p.product, p.qty);
  st.setPromoGroup(key, built.lines);
  toast.success(`${o.name}${built.count > 1 ? ` x${built.count}` : ''}: ${formatCurrency(built.total)}`, { duration: 1800 });
}

/** Cambia cuántas veces va un combo fijo en la venta (0 = lo quita). */
export function setFixedPromoCount(key: string, count: number, offers: Offer[]) {
  const st = usePosStore.getState();
  const line = st.items.find((i) => i.promo?.key === key);
  if (!line?.promo) return;
  if (count <= 0) { st.setPromoGroup(key, []); return; }
  const o = offers.find((x) => x.id === line.promo!.id);
  if (!o) { toast.error('Esta promo ya no está vigente: quítala y agrega los productos sueltos.'); return; }
  const picks = fixedPicks(o).map((p) => ({ ...p, qty: p.qty * count }));
  const built = buildPromoLines(o, picks, key, 'fixed', shortStock(o, picks, key));
  if (built) st.setPromoGroup(key, built.lines);
}

/** Descuento simple (% o monto fijo). `convert` = usa las unidades sueltas que ya están en el carrito. */
export function addOfferProduct(offer: Offer, product: EffProduct, opts: { convert?: boolean } = {}) {
  if (promoKind(offer)) { addPromo(offer, { convert: opts.convert }); return; }
  const addItem = usePosStore.getState().addItem;
  const originalPrice = Number(product.salePrice);
  const finalPrice = discountedPrice(offer, originalPrice);
  const base = packLineFields(product);
  const ids = product.isPack ? base : { productId: `${product.id}#of-${offer.id}` };
  const qty = opts.convert ? takeFromPlainLine(product, Infinity) || 1 : 1;
  const r = addItem({
    ...ids,
    name: `${product.name} (${offerTag(offer)})`,
    barcode: product.barcode, quantity: qty,
    unitPrice: originalPrice, originalPrice, discountAmount: round2(originalPrice - finalPrice), discountPercent: 0,
    stock: Math.max(0, freeStock(product) + (usePosStore.getState().items.find((i) => i.productId === ids.productId)?.quantity ?? 0)),
    // Sin stock en el sistema: se vende igual y se ajusta al cobrar.
    autoAdjust: freeStock(product) < qty || undefined,
    promotionId: offer.id,
  });
  if (r.addedQuantity <= 0) { toast.error(`"${product.name}" no se pudo agregar al carrito.`); return; }
  if (freeStock(product) < 0) toast.warning(`${product.name}: sin stock en el sistema. Se vende igual y el inventario se ajusta al cobrar.`, { duration: 2500 });
  else toast.success(`${product.name} con oferta: ${formatCurrency(finalPrice)} c/u`, { duration: 1500 });
}

/** @deprecated usar addPromo */
export const addCombo = (offer: Offer) => addPromo(offer);

/* ─── Ofertas recomendadas para la venta en curso ────────────────────────── */

export interface CartSuggestion {
  key: string;
  offer: Offer;
  title: string;
  detail: string;
  saving: number;
  apply: () => void;
}

/**
 * Ofertas que aplican a lo que ya está suelto en el carrito, por ahorro:
 * - Combo fijo que incluye algún producto del carrito.
 * - Paquete (de uno o varios productos) que se puede armar con lo suelto.
 * - Descuento de un producto que entró sin él.
 */
export function useCartSuggestions(): CartSuggestion[] {
  const { data: offers } = useLiveOffers();
  const items = usePosStore((s) => s.items);
  return useMemo(() => {
    const plain = new Map(items.filter((i) => !i.productId.includes('#')).map((i) => [i.productId, i]));
    if (plain.size === 0 || !offers) return [];
    const out: CartSuggestion[] = [];
    for (const o of offers) {
      const kind = promoKind(o);
      if (o.type === 'COMBO') {
        const inCart = o.products.filter((e) => !e.product.isPack && plain.has(e.product.id));
        if (inCart.length === 0) continue;
        const missing = o.products.filter((e) => !inCart.includes(e));
        const sum = o.products.reduce((s, { quantity, product }) => s + Number(product.salePrice) * (quantity ?? 1), 0);
        const saving = round2(sum - Number(o.value));
        if (saving <= 0) continue;
        out.push({
          key: `combo-${o.id}`, offer: o, saving,
          title: `${o.name}: ${formatCurrency(Number(o.value))}`,
          detail: missing.length ? `Agrega ${missing.map((m) => m.product.name).join(' y ')} y ahorra ${formatCurrency(saving)}` : `Ya lleva todo: ahorra ${formatCurrency(saving)}`,
          apply: () => addPromo(o, { convert: true }),
        });
        continue;
      }
      if (kind) {
        // Paquete: cuántas unidades sueltas de sus productos ya lleva.
        const entries = o.products.filter((e) => !e.asPack && plain.has(e.product.id));
        if (entries.length === 0) continue;
        const per = unitsPerPromo(promoDef(o));
        const have = entries.reduce((s, e) => s + plain.get(e.product.id)!.quantity, 0);
        const times = Math.max(1, Math.floor(have / per));
        const sample = entries.map((e) => ({ productId: e.product.id, qty: plain.get(e.product.id)!.quantity, price: Number(e.product.salePrice) }));
        const normal = round2((sample.reduce((s, k) => s + k.price * k.qty, 0) / have) * per * times);
        const saving = round2(normal - Number(o.type === 'BUY_X_GET_Y' ? normal * ((o.buyQuantity ?? 2) / (o.getQuantity ?? 3)) : Number(o.value) * times));
        if (saving <= 0) continue;
        const add = Math.max(0, per * times - have);
        out.push({
          key: `pack-${o.id}`, offer: o, saving,
          title: `${kind === 'fixed' ? o.products[0].product.name : o.name}: ${offerTag(o)}`,
          detail: add > 0 ? `Agrega ${add} más y ahorra ${formatCurrency(saving)}` : `Aplica a ${per * times} unidades: ahorra ${formatCurrency(saving)}`,
          apply: () => {
            if (kind === 'fixed') { addPromo(o, { times, convert: true }); return; }
            const prefill: Record<string, number> = {};
            let left = per * times;
            for (const e of entries) { const q = Math.min(left, plain.get(e.product.id)!.quantity); prefill[e.product.id] = q; left -= q; }
            usePromoPickerStore.setState({ offer: o, prefill, convert: true });
          },
        });
        continue;
      }
      if (o.type !== 'PERCENTAGE_DISCOUNT' && o.type !== 'FIXED_DISCOUNT') continue;
      for (const e of o.products) {
        const line = !e.asPack ? plain.get(e.product.id) : undefined;
        if (!line) continue;
        const price = Number(e.product.salePrice);
        const disc = round2(price - discountedPrice(o, price));
        if (disc <= line.discountAmount + 0.001) continue;
        out.push({
          key: `disc-${o.id}-${e.product.id}`, offer: o, saving: round2((disc - line.discountAmount) * line.quantity),
          title: `${e.product.name}: ${offerTag(o)}`,
          detail: `Queda a ${formatCurrency(price - disc)} c/u`,
          apply: () => addOfferProduct(o, e.product, { convert: true }),
        });
      }
    }
    return out.sort((a, b) => b.saving - a.saving);
  }, [offers, items]);
}

/** Lo que cuesta lo elegido en el selector (o null si todavía no completa la promo). */
export function pickerTotal(o: Offer, qty: Record<string, number>) {
  const def = promoDef(o);
  const picks = o.products.filter((e) => (qty[e.product.id] ?? 0) > 0)
    .map((e) => ({ productId: e.product.id, qty: qty[e.product.id], price: Number(e.product.salePrice) }));
  const count = promoCount(def, picks);
  return count === null ? null : { count, total: promoTotal(def, picks, count), per: unitsPerPromo(def) };
}

export const promoUnits = (o: Offer) => unitsPerPromo(promoDef(o));

// Mientras la pantalla de ofertas está abierta, lo que lee el lector de
// códigos (o la cámara) se usa para buscar ofertas de ese producto en vez de
// agregarlo a la venta.
let offerScanHandler: ((code: string) => void) | null = null;
export function setOfferScanHandler(h: ((code: string) => void) | null) { offerScanHandler = h; }
export function routeScanToOffers(code: string): boolean {
  if (!offerScanHandler) return false;
  offerScanHandler(code);
  return true;
}
