// Cálculo de una línea de compra: por unidad o por caja, y con el costo
// escrito como venga en el papel (por unidad, por caja o el total de la línea).
// Funciones puras para poder probarlas (ver lineMath.test.ts).

/** Qué dato de costo escribió la persona; los otros dos se calculan. */
export type CostBy = 'unit' | 'pack' | 'total';

export interface DirectLine {
  productId: string; name: string; isBulk: boolean; bulkUnit: string | null;
  isBonus: boolean; quantity: string; unitCost: string;
  /** Por cajas (o sacos, a granel): sacks = cuántas, weightPerSack = lo que trae cada una. */
  useBulkEntry: boolean; sacks: string; weightPerSack: string; totalCost: string;
  trackExpiry: boolean; batchNumber: string; expiryDate: string;
  // Opcionales: los borradores guardados antes de este cambio no los traen.
  packCost?: string;
  costBy?: CostBy;
  /** false = costo propuesto por el sistema, nadie lo ha tocado. */
  costTouched?: boolean;
  /** Unidades por caja que se proponen al pasar a cajas. */
  packHint?: number | null;
  /** Código del producto en la factura del proveedor (XML). */
  supplierSku?: string;
  /** Precio por unidad de lo pagado cuando la línea también trae regalo: es
   *  el precio que se recuerda del proveedor, no el rebajado por la bonificación. */
  paidUnitCost?: number;
}

const num = (s: string | undefined) => Number(s) || 0;

export const costBasis = (l: DirectLine): CostBy => {
  const by = l.costBy ?? (l.useBulkEntry ? 'total' : 'unit');
  return by === 'pack' && !l.useBulkEntry ? 'unit' : by;
};

export const effQty = (l: DirectLine): number =>
  l.useBulkEntry ? num(l.sacks) * num(l.weightPerSack) : num(l.quantity);

/** Total de la línea sin redondear. Bonificación = 0. */
export function lineTotal(l: DirectLine): number {
  if (l.isBonus) return 0;
  switch (costBasis(l)) {
    case 'total': return effQty(l) > 0 ? num(l.totalCost) : 0;
    case 'pack': return effQty(l) > 0 ? num(l.packCost) * num(l.sacks) : 0;
    default: return num(l.unitCost) * effQty(l);
  }
}

export function effUnitCost(l: DirectLine): number {
  if (l.isBonus) return 0;
  if (costBasis(l) === 'unit') return num(l.unitCost);
  const q = effQty(l);
  return q > 0 ? lineTotal(l) / q : 0;
}

const trim = (n: number, d: number) => String(Number(n.toFixed(d)));

/** Lo que muestra cada campo de costo: lo escrito tal cual, o lo calculado. */
export function costField(l: DirectLine, field: CostBy): string {
  if (l.isBonus) return '0';
  if (costBasis(l) === field) return (field === 'unit' ? l.unitCost : field === 'pack' ? l.packCost : l.totalCost) ?? '';
  const q = effQty(l);
  if (field === 'total') return q > 0 ? lineTotal(l).toFixed(2) : '';
  if (field === 'pack') return num(l.weightPerSack) > 0 ? (effUnitCost(l) * num(l.weightPerSack)).toFixed(2) : '';
  return q > 0 ? trim(effUnitCost(l), 4) : '';
}

/** Cambia entre "por unidad" y "por caja" sin perder cantidad ni costo. */
export function setPackMode(l: DirectLine, on: boolean): Partial<DirectLine> {
  if (on === l.useBulkEntry) return {};
  const by = costBasis(l);
  if (on) {
    const units = num(l.weightPerSack) || l.packHint || 0;
    const q = num(l.quantity);
    // 48 unidades con cajas de 24 → 2 cajas; si no calza, se empieza en 1.
    const packs = units > 0 && q > 0 && Number.isInteger(q / units) ? q / units : 1;
    return { useBulkEntry: true, costBy: by, sacks: l.sacks || String(packs), weightPerSack: units ? String(units) : '' };
  }
  const q = effQty(l);
  return {
    useBulkEntry: false, quantity: q > 0 ? trim(q, 3) : l.quantity, sacks: '',
    ...(by === 'pack' ? { costBy: 'total' as const, totalCost: trim(lineTotal(l), 4) } : { costBy: by }),
  };
}

export interface LineProduct {
  id: string; name: string; isBulk?: boolean; bulkUnit?: string | null; trackExpiry?: boolean; packSize?: number | null;
}

export function newLine(p: LineProduct, o: { cost: number; units?: number; unitsPerPack?: number | null }): DirectLine {
  const units = o.units ?? 1;
  // Se leyó el código de la caja: la línea nace por cajas.
  const asPack = !p.isBulk && units > 1 && units === p.packSize;
  return {
    productId: p.id, name: p.name, isBulk: !!p.isBulk, bulkUnit: p.bulkUnit ?? null,
    isBonus: false, quantity: String(units), unitCost: trim(o.cost, 4),
    useBulkEntry: asPack, sacks: asPack ? '1' : '', weightPerSack: asPack ? String(units) : '', totalCost: '',
    trackExpiry: !!p.trackExpiry, batchNumber: '', expiryDate: '',
    packCost: '', costBy: 'unit', costTouched: false, packHint: o.unitsPerPack ?? p.packSize ?? null,
  };
}

/** Suma una lectura más a una línea que ya estaba. */
export function addUnits(l: DirectLine, units: number): DirectLine {
  if (!l.useBulkEntry) return { ...l, quantity: trim(num(l.quantity) + units, 3) };
  const per = num(l.weightPerSack);
  if (per > 0 && Number.isInteger(units / per)) return { ...l, sacks: trim(num(l.sacks) + units / per, 3) };
  // Una unidad suelta sobre una línea por cajas: pasa a unidades.
  const open = { ...l, ...setPackMode(l, false) };
  return { ...open, quantity: trim(num(open.quantity) + units, 3) };
}

/**
 * Dos renglones de la factura que son el mismo producto (p. ej. 10 pagados y
 * 2 de regalo) van en una sola línea: suman cantidad y se paga lo pagado.
 */
export function mergeLines(a: DirectLine, b: DirectLine): DirectLine {
  const samePack = a.useBulkEntry && b.useBulkEntry && num(a.weightPerSack) === num(b.weightPerSack);
  const total = lineTotal(a) + lineTotal(b);
  return {
    ...a,
    isBonus: a.isBonus && b.isBonus,
    useBulkEntry: samePack,
    sacks: samePack ? trim(num(a.sacks) + num(b.sacks), 3) : '',
    quantity: trim(effQty(a) + effQty(b), 3),
    costBy: 'total', totalCost: trim(total, 4), costTouched: true,
    supplierSku: a.supplierSku ?? b.supplierSku,
    paidUnitCost: a.isBonus !== b.isBonus ? effUnitCost(a.isBonus ? b : a) : a.paidUnitCost ?? b.paidUnitCost,
  };
}

/** Variación contra el último precio de este proveedor; null si es la misma (menos de 1%). */
export function priceChange(unitCost: number, lastPrice: number | null | undefined): { pct: number; up: boolean } | null {
  if (!lastPrice || lastPrice <= 0 || unitCost <= 0) return null;
  const pct = (unitCost / lastPrice - 1) * 100;
  return Math.abs(pct) < 1 ? null : { pct: Math.round(Math.abs(pct)), up: pct > 0 };
}

/* ─── Factura electrónica: ¿la cantidad viene en unidades o en cajas? ───── */

const FIXED_UNITS: Record<string, number> = { DZN: 12, CEN: 100, GRO: 144, MIL: 1000 };
const PACK_CODES = new Set(['BX', 'CT', 'CJ', 'CS', 'PK', 'PA', 'BG', 'SA', 'BE', 'BO', 'CA', 'KT', 'SET', 'TIRA', 'DSP', 'DPC', 'TU', 'CY', 'PF', 'BJ']);
const UNIT_LABELS: Record<string, string> = {
  NIU: 'und', ZZ: 'und', C62: 'und', BX: 'cajas', CT: 'cartones', CJ: 'cajas', CS: 'cajas', PK: 'paquetes', PA: 'paquetes', BG: 'bolsas',
  TIRA: 'tiras', DSP: 'displays', SA: 'sacos', BE: 'fardos', DZN: 'docenas', KGM: 'kg', GRM: 'g', LTR: 'L', CEN: 'cientos', GRO: 'gruesas', MIL: 'millares',
};
export const unitLabel = (code: string) => UNIT_LABELS[code] ?? code.toLowerCase();

/**
 * Cuántas unidades del catálogo trae cada unidad de la factura. El código de
 * unidad no basta (muchos proveedores ponen "NIU" aunque vendan la caja), así
 * que manda el precio: si se parece al de una caja, es una caja.
 * `units: null` = no se sabe, hay que preguntar.
 */
export function guessUnits(code: string, price: number, p: { lastPrice: number | null; costPrice: number; unitsPerPack: number | null; packSize: number | null; isBulk?: boolean }): { units: number | null; ask?: number } {
  if (FIXED_UNITS[code]) return { units: FIXED_UNITS[code] };
  const known = p.unitsPerPack ?? p.packSize;
  const ref = p.lastPrice || p.costPrice;
  const ratio = ref > 0 && price > 0 ? price / ref : null;
  if (known && known > 1) {
    if (ratio) return { units: Math.abs(Math.log(ratio / known)) < Math.abs(Math.log(ratio)) ? known : 1 };
    return { units: PACK_CODES.has(code) ? known : 1 };
  }
  if (PACK_CODES.has(code)) return { units: null, ask: ratio && ratio >= 1.8 ? Math.round(ratio) : undefined };
  // Dice "unidad" pero cuesta varias veces lo de siempre: seguro es una caja.
  if (ratio && ratio >= 2.5) return { units: null, ask: Math.round(ratio) };
  return { units: 1 };
}

/**
 * Con qué se recuerda un renglón para la próxima boleta del mismo proveedor:
 * su código o, si el proveedor no imprime códigos, el texto del renglón.
 */
export function supplierCode(line: { sku?: string | null; description: string }): string {
  const sku = line.sku?.trim();
  if (sku) return sku.slice(0, 60);
  const text = line.description.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
  return text ? `TXT:${text}`.slice(0, 60) : '';
}

/** Igual, para un renglón leído de una foto: la descripción ya dice cuánto trae ("15 pack"). */
export function guessPhotoUnits(line: { unitCode: string; packUnits?: number | null }, price: number, p: Parameters<typeof guessUnits>[2]): ReturnType<typeof guessUnits> {
  const hint = line.packUnits;
  // Lo aprendido en compras anteriores manda sobre lo que dice el papel.
  if (!hint || hint < 2 || p.unitsPerPack) return guessUnits(line.unitCode, price, p);
  // Sin un costo con qué comparar (producto nuevo o bonificación), se cree al papel.
  if (!(p.lastPrice || p.costPrice) || price <= 0) return { units: hint };
  return guessUnits(line.unitCode, price, { ...p, unitsPerPack: hint });
}
