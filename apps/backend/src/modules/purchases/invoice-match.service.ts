// Reconoce una factura electrónica contra el catálogo: proveedor por RUC y
// cada línea por código del proveedor (aprendido en compras anteriores), por
// código de barras o, si no, sugiere productos de nombre parecido.
import { prisma } from '../../database/client';
import { normalizeDocNumber, normalizeSeries } from '../../utils/supplier-doc';
import { nameSimilarity, nameTokens } from '../../utils/name-match';

export interface InvoiceMatchInput {
  supplierId?: string;
  ruc?: string | null;
  docSeries?: string | null;
  docNumber?: string | null;
  lines: Array<{ sku?: string | null; barcode?: string | null; description: string }>;
}

const MIN_SIMILARITY = 0.5;
const MAX_SUGGESTIONS = 4;

/** UPC-A (12) y EAN-13 con 0 adelante son el mismo código; GTIN-14 puede traer ceros. */
function barcodeVariants(code: string): string[] {
  const c = code.trim();
  if (!c) return [];
  const out = new Set([c]);
  if (/^\d+$/.test(c)) {
    const bare = c.replace(/^0+/, '');
    if (bare.length >= 7) [bare, bare.padStart(8, '0'), bare.padStart(12, '0'), bare.padStart(13, '0')].forEach((v) => out.add(v));
  }
  return [...out];
}

export async function matchInvoice(input: InvoiceMatchInput) {
  const supplier = await prisma.supplier.findFirst({
    where: { deletedAt: null, ...(input.supplierId ? { id: input.supplierId } : { taxId: input.ruc?.trim() || '-' }) },
    select: { id: true, businessName: true, taxId: true },
  });

  const [products, catalog] = await Promise.all([
    prisma.product.findMany({
      where: { deletedAt: null, status: 'ACTIVE', isMiscItem: false },
      select: {
        id: true, name: true, barcode: true, packBarcode: true, packSize: true, costPrice: true, currentStock: true,
        isBulk: true, bulkUnit: true, trackExpiry: true,
      },
    }),
    supplier ? prisma.supplierProduct.findMany({
      where: { supplierId: supplier.id },
      select: { productId: true, supplierSku: true, price: true, unitsPerPack: true },
    }) : [],
  ]);

  const series = normalizeSeries(input.docSeries);
  const number = normalizeDocNumber(input.docNumber);
  const duplicate = supplier && series && number
    ? await prisma.purchaseOrder.findFirst({
      where: { supplierId: supplier.id, docSeries: series, docNumber: number, voidedAt: null },
      select: { orderNumber: true },
    }) : null;

  const byCatalog = new Map(catalog.map((c) => [c.productId, c]));
  const indexed = products.map((p) => ({ p, tokens: nameTokens(p.name) }));

  const view = (p: typeof products[number]) => {
    const c = byCatalog.get(p.id);
    return {
      id: p.id, name: p.name, barcode: p.barcode, isBulk: p.isBulk, bulkUnit: p.bulkUnit, trackExpiry: p.trackExpiry,
      currentStock: Number(p.currentStock), costPrice: Number(p.costPrice), packSize: p.packSize,
      lastPrice: c ? Number(c.price) : null, unitsPerPack: c?.unitsPerPack ?? null,
    };
  };

  const lines = input.lines.map((line) => {
    let sameSku: typeof products = [];
    const sku = line.sku?.trim().toUpperCase();
    if (sku) {
      const ids = catalog.filter((c) => c.supplierSku?.trim().toUpperCase() === sku).map((c) => c.productId);
      const known = products.filter((p) => ids.includes(p.id));
      // Un código repetido en dos productos no decide nada: se pregunta.
      if (known.length === 1) return { matchedBy: 'sku' as const, product: view(known[0]), suggestions: [] };
      sameSku = known;
    }
    // Algunos proveedores ponen el código de barras en su propio código.
    const codes = [line.barcode, line.sku].flatMap((c) => (c ? barcodeVariants(c) : [])).filter((c) => /^\d{8,14}$/.test(c));
    if (codes.length) {
      const hit = products.find((p) => (p.barcode && codes.includes(p.barcode)) || (p.packBarcode && codes.includes(p.packBarcode)));
      if (hit) return { matchedBy: 'barcode' as const, product: view(hit), suggestions: [] };
    }
    const tokens = nameTokens(line.description);
    const suggestions = indexed
      // Lo que ya se le compra a este proveedor tiene un empujón.
      .map(({ p, tokens: t }) => ({ p, base: nameSimilarity(tokens, t), bonus: byCatalog.has(p.id) ? 0.1 : 0 }))
      .filter((s) => s.base >= MIN_SIMILARITY)
      .sort((a, b) => (b.base + b.bonus) - (a.base + a.bonus))
      .map((s) => s.p);
    // Primero los que ya se asociaron a ese código, después los parecidos.
    const ordered = [...new Set([...sameSku, ...suggestions])].slice(0, MAX_SUGGESTIONS).map(view);
    return { matchedBy: null, product: null, suggestions: ordered };
  });

  return { supplier, duplicateOf: duplicate?.orderNumber ?? null, lines };
}
