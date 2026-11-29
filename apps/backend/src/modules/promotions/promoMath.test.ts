import { describe, it, expect } from 'vitest';
import { allocate, promoCount, promoTotal, type PromoDef } from './promoMath';

const combo: PromoDef = { type: 'COMBO', value: 10, buyQuantity: null, getQuantity: null,
  products: [{ productId: 'pan', quantity: 4 }, { productId: 'leche', quantity: 1 }, { productId: 'queso', quantity: 1 }] };
const mikes: PromoDef = { type: 'BUNDLE_PRICE', value: 40, buyQuantity: null, getQuantity: 2,
  products: [{ productId: 'limon', quantity: 1 }, { productId: 'fresa', quantity: 1 }] };
const lleva3: PromoDef = { type: 'BUY_X_GET_Y', value: 0, buyQuantity: 2, getQuantity: 3,
  products: [{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }] };

describe('combo fijo', () => {
  it('acepta exactamente sus cantidades, o múltiplos', () => {
    expect(promoCount(combo, [{ productId: 'pan', qty: 4, price: 0.5 }, { productId: 'leche', qty: 1, price: 4 }, { productId: 'queso', qty: 1, price: 9 }])).toBe(1);
    expect(promoCount(combo, [{ productId: 'pan', qty: 8, price: 0.5 }, { productId: 'leche', qty: 2, price: 4 }, { productId: 'queso', qty: 2, price: 9 }])).toBe(2);
  });
  it('rechaza 6 del más caro', () => {
    expect(promoCount(combo, [{ productId: 'queso', qty: 6, price: 9 }])).toBeNull();
    expect(promoCount(combo, [{ productId: 'pan', qty: 3, price: 0.5 }, { productId: 'leche', qty: 1, price: 4 }, { productId: 'queso', qty: 2, price: 9 }])).toBeNull();
  });
  it('rechaza productos que no son del combo', () => {
    expect(promoCount(combo, [{ productId: 'pan', qty: 4, price: 0.5 }, { productId: 'leche', qty: 1, price: 4 }, { productId: 'queso', qty: 1, price: 9 }, { productId: 'otro', qty: 1, price: 1 }])).toBeNull();
  });
});

describe('paquete a elegir', () => {
  it('cualquier mezcla que complete N', () => {
    expect(promoCount(mikes, [{ productId: 'limon', qty: 1, price: 24 }, { productId: 'fresa', qty: 1, price: 24 }])).toBe(1);
    expect(promoCount(mikes, [{ productId: 'limon', qty: 3, price: 24 }, { productId: 'fresa', qty: 1, price: 24 }])).toBe(2);
    expect(promoCount(mikes, [{ productId: 'limon', qty: 3, price: 24 }])).toBeNull();
  });
});

describe('lleva 3 paga 2', () => {
  it('sale gratis la más barata', () => {
    const picks = [{ productId: 'a', qty: 2, price: 5 }, { productId: 'b', qty: 1, price: 3 }];
    expect(promoCount(lleva3, picks)).toBe(1);
    expect(promoTotal(lleva3, picks, 1)).toBe(10);
  });
});

describe('reparto al céntimo', () => {
  it('suma exacto el precio de la promo', () => {
    const picks = [{ productId: 'pan', qty: 4, price: 0.5 }, { productId: 'leche', qty: 1, price: 4.2 }, { productId: 'queso', qty: 1, price: 9.9 }];
    const lines = allocate(10, picks);
    const sum = lines.reduce((s, l) => s + Math.round(l.unitPrice * 100) * l.qty, 0);
    expect(sum).toBe(1000);
    for (const l of lines) expect(Math.round(l.unitPrice * 100)).toBe(l.unitPrice * 100);
  });
  it('parte una línea que no cuadra (10 entre 3)', () => {
    const lines = allocate(10, [{ productId: 'x', qty: 3, price: 4 }]);
    expect(lines.map((l) => [l.qty, l.unitPrice])).toEqual([[2, 3.33], [1, 3.34]]);
  });
  it('nunca cobra más que el precio normal', () => {
    expect(promoTotal(mikes, [{ productId: 'limon', qty: 2, price: 15 }], 1)).toBe(30);
  });
});
