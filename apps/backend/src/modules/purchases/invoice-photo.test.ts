import { describe, expect, it } from 'vitest';
import { photoToInvoice, type PhotoRead } from './invoice-photo';

type Line = PhotoRead['lines'][number];
const line = (description: string, quantity: number, amount: number, o: Partial<Line> = {}): Line =>
  ({ description, quantity, amount, code: null, unit: null, units_inside: null, unit_price: null, is_free: false, unsure: false, ...o });
const read = (o: Partial<PhotoRead>): PhotoRead => ({
  is_purchase_document: true, several_documents: false, doc_type: 'BOLETA', series: 'B001', number: '0000123', issue_date: '2026-12-15',
  currency: 'PEN', supplier_ruc: '20511925593', supplier_name: 'Proveedor', customer_document: null, lines: [], taxable_base: null, igv: null, discount: null, total: null, perception: null, ...o,
});
const sum = (ls: Array<{ total: number }>) => ls.reduce((s, l) => s + l.total, 0);

// Los cuatro formatos salen de boletas reales de la tienda.
describe('photoToInvoice', () => {
  it('percepción aparte y packs', () => {
    const r = photoToInvoice(read({
      supplier_ruc: '20504208843', series: 'BH15', number: '01258434', igv: 8.07, taxable_base: 44.85, total: 52.92, perception: 1.06,
      lines: [line('CIELO AGUA 625 ml 15 pack', 2, 23.52, { unit: 'PK', units_inside: 15, unit_price: 11.76 }), line('CIELO AGUA 1000 ml 6 pack', 3, 29.4, { unit: 'PK', units_inside: 6, unit_price: 9.8 })],
    }));
    expect(r).toMatchObject({ supplierRuc: '20504208843', docNumber: '1258434', payable: 52.92, perception: 1.06, hasIgv: true, igv: 8.07, warnings: [] });
    expect(r.lines.map((l) => [l.unitCode, l.packUnits, l.unsure])).toEqual([['PK', 15, false], ['PK', 6, false]]);
  });
  it('total leído con la percepción sumada', () => {
    const r = photoToInvoice(read({ total: 53.98, perception: 1.06, lines: [line('A', 2, 23.52), line('B', 3, 29.4)] }));
    expect(r).toMatchObject({ payable: 52.92, warnings: [] });
  });
  it('sin columna de unidad ni precio', () => {
    const r = photoToInvoice(read({ igv: 5.42, taxable_base: 30.1, total: 35.52, lines: [line('QUESO', 3, 13.08), line('CHICHARRON', 3, 9.21), line('HOT DOG (CJ x 56UN)', 3, 7.23, { units_inside: 1 }), line('MARGARINA', 6, 6)] }));
    expect(r.warnings).toEqual([]);
    expect(r.lines.every((l) => l.unitCode === 'NIU' && !l.unsure)).toBe(true);
  });
  it('precio sin IGV con importe con IGV no se marca como duda', () => {
    const r = photoToInvoice(read({ total: 37.4, lines: [line('MILO', 1, 24.8, { unit_price: 21.017 }), line('GALLETA', 1, 12.6, { unit_price: 10.678 })] }));
    expect(r.lines.some((l) => l.unsure)).toBe(false);
    expect(r).toMatchObject({ warnings: [], hasIgv: true, igv: 5.71 });
  });
  it('bonificaciones en cero y descuento en el renglón', () => {
    const r = photoToInvoice(read({
      total: 82.1,
      lines: [line('BONIF GILLETTE', 1, 0, { unit_price: 3.75 }), line('BONIF SHAMPOO', 4, 0, { unit_price: 1, is_free: true }), line('GILLETTE TIRA', 1, 45, { unit: 'TIRA', units_inside: 12, unit_price: 46 }), line('ORAL B', 7, 37.1, { unit: 'UND', unit_price: 5.3 })],
    }));
    expect(r).toMatchObject({ hasIgv: false, igv: null });
    expect(r.lines.map((l) => l.isBonus)).toEqual([true, true, false, false]);
    expect(r.warnings).toEqual([]);
    expect(r.lines.some((l) => l.unsure)).toBe(false);
  });
  it('importes sin IGV: se reparte el IGV', () => {
    const r = photoToInvoice(read({ taxable_base: 100, igv: 18, total: 118, lines: [line('A', 1, 60), line('B', 1, 40)] }));
    expect(r.lines.map((l) => Number(l.total.toFixed(2)))).toEqual([70.8, 47.2]);
  });
  it('descuento general', () => {
    const r = photoToInvoice(read({ discount: 10, total: 90, lines: [line('A', 1, 60), line('B', 1, 40)] }));
    expect(sum(r.lines)).toBeCloseTo(90);
  });
  it('no fuerza la suma si no cuadra y marca el renglón raro', () => {
    const r = photoToInvoice(read({ total: 50, lines: [line('A', 1, 30)] }));
    expect(sum(r.lines)).toBe(30);
    expect(r.payable).toBe(50);
    expect(photoToInvoice(read({ total: 24, lines: [line('A', 2, 24, { unit_price: 2 })] })).lines[0].unsure).toBe(true);
  });
  it('no se inventa RUC, fecha ni número', () => {
    const r = photoToInvoice(read({ supplier_ruc: '20511925594', issue_date: '2026-13-40', number: null, total: 1, lines: [line('A', 1, 1)] }));
    expect(r).toMatchObject({ supplierRuc: '', docIssueDate: '', docNumber: '' });
    expect(r.warnings).toHaveLength(3);
  });
});
