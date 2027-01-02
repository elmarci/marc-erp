import { describe, expect, it } from 'vitest';
import { addUnits, costField, effQty, effUnitCost, guessPhotoUnits, guessUnits, lineTotal, mergeLines, newLine, priceChange, setPackMode, supplierCode } from './lineMath';

const p = { id: 'a', name: 'Galleta', packSize: 24 };
const line = (o = {}) => ({ ...newLine(p, { cost: 2 }), ...o });

describe('línea de compra', () => {
  it('3 cajas de 24 por S/ 150 en total', () => {
    const l = line({ useBulkEntry: true, sacks: '3', weightPerSack: '24', costBy: 'total', totalCost: '150' });
    expect(effQty(l)).toBe(72);
    expect(effUnitCost(l)).toBeCloseTo(2.08333, 4);
    expect(effQty(l) * effUnitCost(l)).toBeCloseTo(150, 8);
    expect(costField(l, 'pack')).toBe('50.00');
  });
  it('costo por caja: al cambiar las cajas cambia el total', () => {
    const l = line({ useBulkEntry: true, sacks: '2', weightPerSack: '24', costBy: 'pack', packCost: '50' });
    expect(lineTotal(l)).toBe(100);
    expect(lineTotal({ ...l, sacks: '3' })).toBe(150);
  });
  it('por unidad con el total de la línea', () => {
    const l = line({ quantity: '12', costBy: 'total', totalCost: '30' });
    expect(costField(l, 'unit')).toBe('2.5');
  });
  it('pasar a cajas y volver no cambia cantidad ni costo', () => {
    const l = line({ quantity: '48' });
    const packs = { ...l, ...setPackMode(l, true) };
    expect(packs.sacks).toBe('2');
    expect(lineTotal(packs)).toBe(96);
    const back = { ...packs, packCost: '50', costBy: 'pack' as const };
    const units = { ...back, ...setPackMode(back, false) };
    expect(effQty(units)).toBe(48);
    expect(lineTotal(units)).toBe(100);
  });
  it('borrador antiguo a granel sigue calculando por total', () => {
    const l = line({ useBulkEntry: true, sacks: '2', weightPerSack: '50', totalCost: '300', costBy: undefined });
    expect(effUnitCost(l)).toBe(3);
  });
  it('leer el código de la caja suma cajas; una unidad suelta pasa a unidades', () => {
    const l = newLine(p, { cost: 2, units: 24 });
    expect(l.useBulkEntry).toBe(true);
    expect(effQty(addUnits(l, 24))).toBe(48);
    expect(effQty(addUnits(l, 1))).toBe(25);
  });
  it('bonificación no cuesta', () => {
    expect(lineTotal(line({ isBonus: true, quantity: '5' }))).toBe(0);
  });
  it('10 pagados + 2 de regalo del mismo producto', () => {
    const m = mergeLines(line({ quantity: '10', costBy: 'total', totalCost: '60' }), line({ quantity: '2', isBonus: true }));
    expect(effQty(m)).toBe(12);
    expect(lineTotal(m)).toBe(60);
    expect(m.isBonus).toBe(false);
    expect(m.paidUnitCost).toBe(6);
  });
  it('avisa cambios de precio desde 1%', () => {
    expect(priceChange(2.2, 2)).toEqual({ pct: 10, up: true });
    expect(priceChange(1.8, 2)).toEqual({ pct: 10, up: false });
    expect(priceChange(2.08333, 2.0833)).toBeNull();
    expect(priceChange(2, null)).toBeNull();
  });
});

describe('unidades de la factura', () => {
  const prod = { lastPrice: 2, costPrice: 2, unitsPerPack: 24, packSize: null };
  it('el precio decide aunque el código diga unidad', () => {
    expect(guessUnits('NIU', 50, prod).units).toBe(24);
    expect(guessUnits('BX', 2.1, prod).units).toBe(1);
  });
  it('docena siempre es 12', () => expect(guessUnits('DZN', 24, prod).units).toBe(12));
  it('pregunta cuando no sabe', () => {
    const unknown = { lastPrice: null, costPrice: 2, unitsPerPack: null, packSize: null };
    expect(guessUnits('BX', 48, unknown)).toEqual({ units: null, ask: 24 });
    expect(guessUnits('NIU', 24, unknown)).toEqual({ units: null, ask: 12 });
    expect(guessUnits('NIU', 2.1, unknown).units).toBe(1);
  });
});

describe('guessPhotoUnits', () => {
  const p = { lastPrice: null, costPrice: 0, unitsPerPack: null, packSize: null };
  it('cree al papel cuando no hay con qué comparar', () => {
    expect(guessPhotoUnits({ unitCode: 'PK', packUnits: 15 }, 11.76, p).units).toBe(15);
    expect(guessPhotoUnits({ unitCode: 'NIU', packUnits: 24 }, 0, { ...p, costPrice: 1 }).units).toBe(24);
  });
  it('si el precio es el de una unidad, entra por unidad', () => {
    expect(guessPhotoUnits({ unitCode: 'NIU', packUnits: 56 }, 2.41, { ...p, costPrice: 2.4 }).units).toBe(1);
  });
  it('manda lo aprendido del proveedor', () => {
    expect(guessPhotoUnits({ unitCode: 'PK', packUnits: 6 }, 24, { ...p, lastPrice: 2, unitsPerPack: 12 }).units).toBe(12);
  });
});

describe('supplierCode', () => {
  it('usa el código del proveedor si lo imprime', () => expect(supplierCode({ sku: ' 608462 ', description: 'X' })).toBe('608462'));
  it('sin código recuerda el texto, sin importar tildes, espacios ni signos', () => {
    const a = supplierCode({ sku: null, description: 'GALL. Limón  CJ x 56UN' });
    expect(a).toBe('TXT:GALLLIMONCJX56UN');
    expect(supplierCode({ description: 'gall limon cj X 56 un' })).toBe(a);
  });
  it('cabe en el campo de la base y queda vacío si no hay texto', () => {
    expect(supplierCode({ description: 'A'.repeat(200) })).toHaveLength(60);
    expect(supplierCode({ description: ' - ' })).toBe('');
  });
});
