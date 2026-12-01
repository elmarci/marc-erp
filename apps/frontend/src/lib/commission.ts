// Comisión por pago con tarjeta (POS Izipay): se cobra al cliente encima de
// la venta. Misma fórmula en el frontend (apps/backend/src/utils/commission.ts)
// para que lo que muestra la pantalla de cobro calce al céntimo con lo que se
// guarda.

export const CARD_METHODS = ['DEBIT_CARD', 'CREDIT_CARD'];

export function isCardMethod(method: string): boolean {
  return CARD_METHODS.includes(method);
}

// Redondeo al céntimo más cercano (medio céntimo sube). El paso intermedio a
// 6 decimales evita que el error de punto flotante baje un caso exacto —
// 25 × 4.06 da 101.49999999999999 en vez de 101.5.
export function cardCommission(amount: number, percent: number): number {
  if (!(amount > 0) || !(percent > 0)) return 0;
  const cents = Math.round(amount * percent * 1e6) / 1e6;
  return Math.round(cents) / 100;
}

export const DEFAULT_CARD_COMMISSION_PERCENT = 3.5;

// Débito y crédito son lo mismo para el negocio (misma comisión, mismo POS):
// en pantallas y arqueos se muestran juntos como "Tarjeta" (clave DEBIT_CARD).
export function mergeCardMethods<T extends Record<string, number>>(byMethod: T): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(byMethod)) {
    const key = k === 'CREDIT_CARD' ? 'DEBIT_CARD' : k;
    out[key] = Math.round(((out[key] ?? 0) + Number(v)) * 100) / 100;
  }
  return out;
}
