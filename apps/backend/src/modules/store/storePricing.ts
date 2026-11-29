// Precio de cada línea de un pedido web, decidido por el SERVIDOR.
//
// Antes se usaba tal cual el `unitPrice` que mandaba el celular: cualquiera
// que armara la petición a mano podía pedir un arroz a S/ 0.01. Ahora el
// precio del cliente solo sirve como pista de QUÉ oferta vio, y se cobra
// siempre un precio legítimo calculado acá:
//   - Producto suelto: precio de venta, o el precio con una oferta de
//     descuento activa en la tienda que incluya ese producto.
//   - Promo armada (id "bundle-<oferta>-<producto>"): se valida y se cobra
//     en store.service con promotions/promoMath.ts (combo fijo exacto,
//     paquete a elegir completo).
// Nunca se cobra MENOS que el precio legítimo más bajo, y nunca más que el
// precio de venta.

export type PromoForPricing = {
  id: string;
  type: string;
  value: unknown;
  valueType: string | null;
  buyQuantity: number | null;
  getQuantity: number | null;
  products: Array<{ productId: string; quantity: number; product: { salePrice: unknown } }>;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

export function discountPrices(salePrice: number, promo: PromoForPricing): number[] {
  const v = Number(promo.value);
  if (promo.type === 'PERCENTAGE_DISCOUNT') return [r2(salePrice * (1 - v / 100))];
  if (promo.type === 'FIXED_DISCOUNT') return [Math.max(0, r2(salePrice - v))];
  // La tienda muestra la hora feliz como %, el POS respeta valueType: se
  // aceptan los dos para no cobrarle al cliente distinto de lo que vio.
  if (promo.type === 'HAPPY_HOUR') {
    const pct = r2(salePrice * (1 - v / 100));
    return promo.valueType === 'FIXED' ? [Math.max(0, r2(salePrice - v)), pct] : [pct];
  }
  return [];
}

// El precio legítimo más bajo que sea >= al que pidió el cliente (con un
// céntimo de tolerancia por redondeo). Si pidió menos que todo lo legítimo,
// se cobra el legítimo más bajo; si pidió más que el precio de venta, el de
// venta.
export function pickPrice(clientPrice: number | undefined, candidates: number[], salePrice: number): number {
  const legit = [...new Set([salePrice, ...candidates.filter(c => c <= salePrice)])].sort((a, b) => a - b);
  if (clientPrice === undefined) return salePrice;
  return legit.find(c => c >= clientPrice - 0.01) ?? salePrice;
}
