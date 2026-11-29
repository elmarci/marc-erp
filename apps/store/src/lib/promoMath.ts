// Cuentas de las promos armadas, iguales en el POS, la tienda y el servidor.
// (Copia exacta en apps/backend/src/modules/promotions/promoMath.ts y
// apps/frontend/src/modules/pos/promoMath.ts: si cambias una, cambia las tres.)
//
// Tres clases de promo armada:
//   - COMBO = combo FIJO: cada producto lleva su cantidad definida en la
//     promo (2 panes + 1 leche). No hay nada que elegir: cualquier otra mezcla
//     NO es el combo. (Antes la tienda dejaba elegir "6 de cualquiera" y se
//     llevaban 6 del más caro.)
//   - BUNDLE_PRICE = paquete A ELEGIR: N unidades (o N paquetes, si la promo
//     es sobre el six pack) por S/ X, mezclando como quiera entre los
//     productos de la lista (sabores de Mike's).
//   - BUY_X_GET_Y = lleva N paga M, también mezclable: se pagan las M más
//     caras de cada N y las otras salen gratis.

export interface PromoDef {
  type: string;
  value: number;
  buyQuantity: number | null;
  getQuantity: number | null;
  /** quantity solo cuenta en COMBO. */
  products: Array<{ productId: string; quantity: number }>;
}

/** Una línea de lo elegido: cantidad en la unidad de la promo (unidad o paquete) y su precio normal. */
export interface PromoPick { productId: string; qty: number; price: number }

export const isGroupPromo = (type: string) => type === 'COMBO' || type === 'BUNDLE_PRICE' || type === 'BUY_X_GET_Y';

/** Unidades que forman UNA vez la promo. */
export function unitsPerPromo(p: PromoDef): number {
  if (p.type === 'COMBO') return p.products.reduce((s, x) => s + (x.quantity || 1), 0);
  if (p.type === 'BUNDLE_PRICE') return p.getQuantity ?? p.products.length;
  if (p.type === 'BUY_X_GET_Y') return p.getQuantity ?? 3;
  return 0;
}

/**
 * Cuántas veces entra la promo en lo elegido, o null si lo elegido NO es la
 * promo (falta algo, sobra algo, trae un producto que no es de la promo, o
 * en un combo fijo no respeta las cantidades).
 */
export function promoCount(p: PromoDef, picks: PromoPick[]): number | null {
  const listed = new Map(p.products.map((x) => [x.productId, x.quantity || 1]));
  const qty = new Map<string, number>();
  for (const k of picks) {
    if (!listed.has(k.productId) || !(k.qty > 0) || !Number.isInteger(k.qty)) return null;
    qty.set(k.productId, (qty.get(k.productId) ?? 0) + k.qty);
  }
  if (qty.size === 0) return null;
  if (p.type === 'COMBO') {
    let count: number | null = null;
    for (const [id, per] of listed) {
      const got = qty.get(id) ?? 0;
      if (got === 0 || got % per !== 0) return null;
      const c = got / per;
      if (count !== null && c !== count) return null;
      count = c;
    }
    return count;
  }
  const per = unitsPerPromo(p);
  if (per <= 0) return null;
  const total = [...qty.values()].reduce((s, n) => s + n, 0);
  return total % per === 0 ? total / per : null;
}

const cents = (n: number) => Math.round(n * 100);

/** Lo que se cobra por lo elegido con la promo aplicada `count` veces. Nunca más que el precio normal. */
export function promoTotal(p: PromoDef, picks: PromoPick[], count: number): number {
  const normal = picks.reduce((s, k) => s + cents(k.price) * k.qty, 0);
  let total = normal;
  if (p.type === 'COMBO' || p.type === 'BUNDLE_PRICE') {
    total = cents(Number(p.value)) * count;
  } else if (p.type === 'BUY_X_GET_Y') {
    // Gratis las más baratas: (N - M) por cada vez que entra la promo.
    const free = Math.max(0, ((p.getQuantity ?? 3) - (p.buyQuantity ?? 2)) * count);
    const prices = picks.flatMap((k) => Array<number>(k.qty).fill(cents(k.price))).sort((a, b) => a - b);
    total = normal - prices.slice(0, free).reduce((s, c) => s + c, 0);
  }
  return Math.min(total, normal) / 100;
}

/**
 * Reparte `total` entre las líneas en proporción a su precio normal, al
 * céntimo exacto: la suma de las líneas da SIEMPRE el total de la promo. Cada
 * línea sale con precio unitario de 2 decimales; si una línea no cuadra al
 * céntimo se parte en dos (ej. 2 a S/ 3.33 y 1 a S/ 3.34), lo que nadie ve
 * porque la promo se muestra como una sola línea.
 */
export function allocate<T extends PromoPick>(total: number, picks: T[]): Array<T & { unitPrice: number }> {
  const T = cents(total);
  const weights = picks.map((k) => cents(k.price) * k.qty);
  const W = weights.reduce((s, w) => s + w, 0);
  const qtyW = picks.reduce((s, k) => s + k.qty, 0);
  const exact = picks.map((k, i) => (W > 0 ? (T * weights[i]) / W : (T * k.qty) / qtyW));
  const base = exact.map(Math.floor);
  let rest = T - base.reduce((s, c) => s + c, 0);
  const order = exact.map((e, i) => [e - base[i], i] as const).sort((a, b) => b[0] - a[0]);
  for (let j = 0; rest > 0; j = (j + 1) % order.length, rest--) base[order[j][1]]++;

  const out: Array<T & { unitPrice: number }> = [];
  picks.forEach((k, i) => {
    const per = Math.floor(base[i] / k.qty);
    const extra = base[i] - per * k.qty; // unidades que llevan 1 céntimo más
    if (extra < k.qty) out.push({ ...k, qty: k.qty - extra, unitPrice: per / 100 });
    if (extra > 0) out.push({ ...k, qty: extra, unitPrice: (per + 1) / 100 });
  });
  return out;
}

/** Cuánto ahorró la venta con cada promo (para PromotionApplication). */
export function savingsByPromotion(items: Array<{ promotionId?: string | null; originalPrice: number; unitPrice: number; quantity: number }>) {
  const out = new Map<string, number>();
  for (const i of items) {
    if (!i.promotionId) continue;
    const saved = Math.max(0, (i.originalPrice - i.unitPrice) * i.quantity);
    out.set(i.promotionId, (out.get(i.promotionId) ?? 0) + saved);
  }
  return [...out].map(([promotionId, discount]) => ({ promotionId, discount: Math.round(discount * 100) / 100 }));
}
