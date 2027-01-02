// Lee la factura o boleta electrónica (XML UBL de SUNAT) que entrega el
// proveedor. Se lee en el navegador: el archivo no se sube a ningún lado.

export interface InvoiceXmlLine {
  description: string; sku: string | null; barcode: string | null;
  quantity: number; unitCode: string;
  /** Total del renglón con impuestos y descuentos: lo que se paga. */
  total: number;
  isBonus: boolean;
  /** Solo de foto: unidades que trae cada una según la descripción, y si se leyó con duda. */
  packUnits?: number | null; unsure?: boolean;
}
export interface InvoiceXml {
  docType: 'FACTURA' | 'BOLETA' | 'TICKET' | 'NOTA_VENTA' | 'OTHER';
  docSeries: string; docNumber: string; docIssueDate: string;
  supplierRuc: string; supplierName: string;
  lines: InvoiceXmlLine[];
  hasIgv: boolean;
  /** IGV dentro del total; null si el comprobante no lo dice. */
  igv: number | null;
  perception: number;
  /** DNI o RUC del cliente que figura en el comprobante. */
  customerDocument: string;
  /** Importe total del comprobante, sin percepción. */
  payable: number;
  warnings: string[];
  /** Direcciones de las fotos leídas; con ellas los montos se pueden corregir. */
  photos?: string[];
}

const kids = (el: Element | null | undefined, name: string) => el ? Array.from(el.children).filter((c) => c.localName === name) : [];
/** Primer elemento siguiendo la ruta de hijos directos. */
const at = (el: Element | null | undefined, ...path: string[]): Element | null =>
  path.reduce<Element | null>((cur, name) => kids(cur, name)[0] ?? null, el ?? null);
const text = (el: Element | null) => el?.textContent?.trim() || '';
const num = (el: Element | null) => { const n = Number(text(el)); return Number.isFinite(n) ? n : 0; };
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

/** Lee los bytes con la codificación que declara el XML (muchos vienen en ISO-8859-1). */
export function decodeXml(buf: ArrayBuffer): string {
  const head = new TextDecoder('latin1').decode(buf.slice(0, 200));
  const enc = head.match(/encoding=["']([\w-]+)["']/i)?.[1] ?? 'utf-8';
  try { return new TextDecoder(enc).decode(buf); } catch { return new TextDecoder().decode(buf); }
}

const PERCEPTION_CODES = ['51', '52', '53'];
const FREE_TAX_SCHEME = '9996'; // operación gratuita

export function parseInvoiceXml(xml: string): InvoiceXml {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const root = doc.documentElement;
  if (doc.getElementsByTagName('parsererror').length) throw new Error('El archivo no es un XML válido.');
  if (root.localName === 'ApplicationResponse') throw new Error('Ese archivo es la constancia de SUNAT (CDR), no la factura. Pide al proveedor el XML de la factura.');
  if (root.localName === 'CreditNote' || root.localName === 'DebitNote') throw new Error('Ese archivo es una nota de crédito o débito, no una compra.');
  if (root.localName !== 'Invoice') throw new Error('Ese XML no es una factura ni una boleta electrónica.');

  const [docSeries = '', rawNumber = ''] = text(at(root, 'ID')).split('-');
  const typeCode = text(at(root, 'InvoiceTypeCode'));
  const party = at(root, 'AccountingSupplierParty');
  const supplierRuc = text(at(party, 'Party', 'PartyIdentification', 'ID')) || text(at(party, 'CustomerAssignedAccountID'));
  const supplierName = text(at(party, 'Party', 'PartyLegalEntity', 'RegistrationName')) || text(at(party, 'Party', 'PartyName', 'Name'));
  const warnings: string[] = [];

  const currency = text(at(root, 'DocumentCurrencyCode'));
  if (currency && currency !== 'PEN') throw new Error(`La factura está en ${currency === 'USD' ? 'dólares' : currency}. Regístrala a mano en soles.`);

  let hasIgv = false;
  let lines: InvoiceXmlLine[] = kids(root, 'InvoiceLine').map((l) => {
    const qtyEl = at(l, 'InvoicedQuantity');
    const subtotals = kids(l, 'TaxTotal').flatMap((t) => kids(t, 'TaxSubtotal'));
    const scheme = (s: Element) => text(at(s, 'TaxCategory', 'TaxScheme', 'ID'));
    const isBonus = num(at(l, 'Price', 'PriceAmount')) === 0
      || num(at(l, 'LineExtensionAmount')) === 0
      || subtotals.some((s) => scheme(s) === FREE_TAX_SCHEME);
    const tax = sum(kids(l, 'TaxTotal').map((t) => num(at(t, 'TaxAmount'))));
    if (!isBonus && subtotals.some((s) => scheme(s) === '1000' && num(at(s, 'TaxAmount')) > 0)) hasIgv = true;
    return {
      description: kids(at(l, 'Item'), 'Description').map(text).join(' ').replace(/\s+/g, ' ').trim() || 'Sin descripción',
      sku: text(at(l, 'Item', 'SellersItemIdentification', 'ID')) || null,
      barcode: text(at(l, 'Item', 'StandardItemIdentification', 'ID')) || null,
      quantity: num(qtyEl), unitCode: (qtyEl?.getAttribute('unitCode') || 'NIU').toUpperCase(),
      total: isBonus ? 0 : round2(num(at(l, 'LineExtensionAmount')) + tax),
      isBonus,
    };
  }).filter((l) => l.quantity > 0);
  if (lines.length === 0) throw new Error('La factura no trae productos.');

  // La percepción va aparte: como cargo del comprobante o en la forma de pago.
  const charges = kids(root, 'AllowanceCharge');
  const perception = round2(sum(charges.filter((c) => text(at(c, 'ChargeIndicator')) === 'true'
    && PERCEPTION_CODES.includes(text(at(c, 'AllowanceChargeReasonCode')))).map((c) => num(at(c, 'Amount')))));

  const totals = at(root, 'LegalMonetaryTotal');
  const payable = num(at(totals, 'PayableAmount'));
  const goods = sum(lines.map((l) => l.total));
  const hasGlobalDiscount = charges.some((c) => text(at(c, 'ChargeIndicator')) === 'false');
  const diff = payable - goods;
  if (Math.abs(diff) > 0.05 && Math.abs(diff - perception) > 0.05) {
    if (hasGlobalDiscount && diff < 0 && payable > 0 && num(at(totals, 'PrepaidAmount')) === 0) {
      // Descuento global: se reparte entre los renglones para que el costo sea el real.
      lines = lines.map((l) => ({ ...l, total: l.total * (payable / goods) }));
      warnings.push(`La factura trae un descuento general de S/ ${(-diff).toFixed(2)}: se repartió entre los productos.`);
    } else {
      warnings.push(`Los productos suman S/ ${goods.toFixed(2)} y la factura dice S/ ${payable.toFixed(2)}. Revisa los montos antes de registrar.`);
    }
  }

  const igvSum = round2(sum(kids(root, 'TaxTotal').flatMap((t) => kids(t, 'TaxSubtotal'))
    .filter((s) => text(at(s, 'TaxCategory', 'TaxScheme', 'ID')) === '1000').map((s) => num(at(s, 'TaxAmount')))));
  const customer = at(root, 'AccountingCustomerParty');

  return {
    docType: typeCode === '03' ? 'BOLETA' : 'FACTURA',
    docSeries, docNumber: rawNumber.replace(/^0+(?=\d)/, ''), docIssueDate: text(at(root, 'IssueDate')),
    supplierRuc, supplierName, lines, hasIgv, igv: hasIgv && igvSum > 0 ? igvSum : null, perception,
    customerDocument: text(at(customer, 'Party', 'PartyIdentification', 'ID')) || text(at(customer, 'CustomerAssignedAccountID')),
    payable: Math.abs(diff - perception) <= 0.05 && perception > 0 ? round2(payable - perception) : payable,
    warnings,
  };
}
