// Papeles de fiados: estado de cuenta (liquidación) y recibo de abono, en
// ticketera, en hoja A4 (o PDF desde el mismo diálogo de impresión) y como
// texto para WhatsApp. Ninguno cobra nada: solo arman e imprimen.
import { api } from '@/services/api';
import { printThermalHtml } from '@/lib/printThermal';
import { DEBT_METHOD_LABELS } from './types';

export interface DebtPaymentPart { method: string; amount: number; commission: number; reference: string | null }
export interface DebtPaymentGroup {
  groupId: string; paidAt: string; amount: number; commission: number; notes: string | null; method: string;
  parts: DebtPaymentPart[];
  allocations: Array<{ saleId: string | null; saleNumber: string | null; saleDate: string | null; amount: number }>;
  cashierName: string | null; voidedAt: string | null; voidReason: string | null; voidedByName: string | null;
}
export interface StatementSale {
  id: string; saleNumber: string; createdAt: string; totalAmount: number;
  creditAmount: number; paidOnCredit: number; outstanding: number;
  items?: Array<{ productName: string; quantity: number; unitPrice: number; subtotal: number }>;
}
export interface Statement {
  customer: { id: string; name: string; phone: string | null; taxId: string | null; taxIdType: string | null; address: string | null; creditLimit: number };
  generatedAt: string;
  sales: StatementSale[];
  payments: DebtPaymentGroup[];
  totals: { credit: number; paidOnCredit: number; outstanding: number; storedBalance: number };
}

export interface Biz {
  name: string; ruc: string; address: string; phone: string; logoUrl: string;
  payMethods: string[];
  /** Igual que payMethods pero corto, para que no se parta en el celular. */
  waPayMethods: string[];
}

export async function loadBiz(): Promise<Biz> {
  let rows: Array<{ key: string; value: string }> = [];
  try { rows = (await api.get<{ data: Array<{ key: string; value: string }> }>('/settings')).data.data; } catch { /* nombre genérico */ }
  const get = (k: string, d = '') => rows.find((s) => s.key === k)?.value || d;
  const pct = Number(get('card_commission_percent', '3.5')) || 0;
  const methods = get('debt_payment_methods', 'Efectivo').split('|').map((s) => s.trim()).filter(Boolean);
  const waMethods = pct > 0 ? [...methods, `Tarjeta (+${pct}% de comisión)`] : methods;
  if (pct > 0) methods.push(`Tarjeta crédito/débito: comisión +${pct}% del total`);
  return {
    name: get('business_name', 'Minimarket'), ruc: get('business_ruc'), address: get('business_address'), phone: get('business_phone'),
    logoUrl: get('business_logo_url'),
    payMethods: methods,
    waPayMethods: waMethods,
  };
}

export const money = (n: number) => `S/ ${n.toFixed(2)}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
export const dShort = (iso: string) => new Date(iso).toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: '2-digit' });
export const dTime = (iso: string) => new Date(iso).toLocaleString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export const qty = (q: number) => (Number.isInteger(q) ? String(q) : q.toFixed(3).replace(/0+$/, ''));
export const methodLabel = (m: string) => (m === 'MIXED' ? 'Mixto' : DEBT_METHOD_LABELS[m] ?? m);

/* ─── Estado de cuenta: ticketera ──────────────────────────────────────── */
export async function printStatementThermal(st: Statement, withItems: boolean) {
  const biz = await loadBiz();
  const sales = st.sales.map((s) => {
    const partial = s.creditAmount < s.totalAmount - 0.009;
    return `
    <div style="margin-top:4px">
      <div class="row"><span>${dShort(s.createdAt)} ${esc(s.saleNumber)}</span></div>
      ${withItems && s.items ? s.items.map((i) => `<div class="row" style="font-size:11px"><span>${qty(i.quantity)} ${esc(i.productName).slice(0, 26)}</span><span>${i.subtotal.toFixed(2)}</span></div>`).join('') : ''}
      ${partial ? `<div class="row" style="font-size:11px"><span>Venta ${money(s.totalAmount)}, pagó al contado</span><span>${(s.totalAmount - s.creditAmount).toFixed(2)}</span></div>` : ''}
      <div class="row"><span>Fiado</span><span>${money(s.creditAmount)}</span></div>
      ${s.paidOnCredit > 0.009 ? `<div class="row"><span>Abonado</span><span>-${s.paidOnCredit.toFixed(2)}</span></div>` : ''}
      <div class="row b"><span>Debe</span><span>${money(s.outstanding)}</span></div>
    </div>`;
  }).join('<div style="border-top:1px dotted #000;margin:3px 0"></div>');

  const pays = st.payments.length ? `
    <div class="line"></div>
    <p class="b">Abonos recibidos</p>
    ${st.payments.map((p) => `<div class="row"><span>${dShort(p.paidAt)} ${esc(methodLabel(p.method))}</span><span>${money(p.amount)}</span></div>`).join('')}` : '';

  const body = `
  <p class="c b" style="font-size:14px">${esc(biz.name)}</p>
  ${biz.ruc ? `<p class="c">RUC ${esc(biz.ruc)}</p>` : ''}
  ${biz.address ? `<p class="c" style="font-size:11px">${esc(biz.address)}</p>` : ''}
  <div class="line"></div>
  <p class="c b" style="font-size:13px">ESTADO DE CUENTA</p>
  <p class="c" style="font-size:11px">No es comprobante de pago</p>
  <div class="line"></div>
  <div class="row"><span>Cliente:</span><span>${esc(st.customer.name)}</span></div>
  <div class="row"><span>Fecha:</span><span>${dTime(st.generatedAt)}</span></div>
  <div class="row"><span>Compras pendientes:</span><span>${st.sales.length}</span></div>
  <div class="line"></div>
  ${st.sales.length ? sales : '<p class="c">Sin deuda pendiente</p>'}
  ${pays}
  <div class="line"></div>
  <div class="row b" style="font-size:15px"><span>TOTAL A PAGAR</span><span>${money(st.totals.outstanding)}</span></div>
  <div class="line"></div>
  <p class="b">Puede pagar con:</p>
  ${biz.payMethods.map((m) => `<p>- ${esc(m)}</p>`).join('')}
  <p class="c" style="margin-top:8px">Puede pagar todo o una parte.</p>
  <p class="c">¡Gracias por su preferencia!</p>`;
  await printThermalHtml('Estado de cuenta', body);
}

/* ─── Impresión en hoja A4 (también "Guardar como PDF") ────────────────── */
function printA4(title: string, html: string) {
  const iframe = document.createElement('iframe');
  Object.assign(iframe.style, { position: 'fixed', right: '0', bottom: '0', width: '0', height: '0', border: '0' });
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow?.document;
  if (!doc) { iframe.remove(); return; }
  doc.open();
  doc.write(`<html><head><title>${esc(title)}</title><style>
    @page { size: A4; margin: 14mm; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; color: #0f172a; font-size: 11.5px; margin: 0;
      -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #235AB7; padding-bottom: 10px; }
    .head img { height: 46px; }
    .biz { font-size: 16px; font-weight: 700; color: #0D4AA1; }
    .muted { color: #64748b; }
    h1 { font-size: 18px; margin: 0; color: #0D4AA1; text-align: right; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 24px; margin: 14px 0; }
    table { width: 100%; border-collapse: collapse; margin-top: 6px; }
    th { text-align: left; font-size: 10.5px; text-transform: uppercase; letter-spacing: .03em; color: #475569; border-bottom: 1.5px solid #cbd5e1; padding: 6px 6px; }
    td { padding: 5px 6px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    .r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .sale td { background: #f1f5fb; font-weight: 600; }
    .item td { color: #475569; font-size: 10.5px; padding-top: 2px; padding-bottom: 2px; border-bottom: 0; }
    .owe { color: #0D4AA1; font-weight: 700; }
    .total { margin-top: 14px; display: flex; justify-content: flex-end; }
    .total div { background: #235AB7; color: #fff; padding: 10px 16px; border-radius: 6px; font-size: 16px; font-weight: 700; }
    .total span { font-weight: 400; font-size: 12px; margin-right: 12px; }
    .pay { margin-top: 18px; border: 1px solid #cbd5e1; border-left: 4px solid #4AAC03; border-radius: 6px; padding: 10px 14px; }
    .pay p { margin: 2px 0; }
    h2 { font-size: 12.5px; margin: 18px 0 2px; color: #0f172a; }
    .foot { margin-top: 18px; text-align: center; color: #64748b; font-size: 10.5px; }
  </style></head><body>${html}</body></html>`);
  doc.close();
  const cleanup = () => iframe.remove();
  iframe.contentWindow?.addEventListener('afterprint', cleanup);
  setTimeout(cleanup, 60000);
  iframe.onload = () => {
    // Espera a que cargue el logo para que salga en la hoja.
    const imgs = Array.from(doc.images);
    Promise.all(imgs.map((i) => (i.complete ? Promise.resolve() : new Promise((r) => { i.onload = r; i.onerror = r; }))))
      .then(() => { iframe.contentWindow?.focus(); iframe.contentWindow?.print(); });
  };
}

function a4Header(biz: Biz, title: string, subtitle: string) {
  return `
  <div class="head">
    <div>
      ${biz.logoUrl ? `<img src="${esc(biz.logoUrl)}" alt="">` : ''}
      <div class="biz">${esc(biz.name)}</div>
      <div class="muted">${[biz.ruc && `RUC ${biz.ruc}`, biz.address, biz.phone && `Tel. ${biz.phone}`].filter(Boolean).map((x) => esc(String(x))).join(' · ')}</div>
    </div>
    <div><h1>${esc(title)}</h1><div class="muted" style="text-align:right">${esc(subtitle)}</div></div>
  </div>`;
}

export async function printStatementA4(st: Statement, withItems: boolean) {
  const biz = await loadBiz();
  const rows = st.sales.map((s) => `
    <tr class="sale">
      <td>${dShort(s.createdAt)}</td><td>${esc(s.saleNumber)}</td>
      <td class="r">${money(s.totalAmount)}</td><td class="r">${money(s.creditAmount)}</td>
      <td class="r">${s.paidOnCredit > 0.009 ? `-${money(s.paidOnCredit)}` : '—'}</td><td class="r owe">${money(s.outstanding)}</td>
    </tr>
    ${withItems && s.items ? s.items.map((i) => `<tr class="item"><td></td><td colspan="3">${qty(i.quantity)} × ${esc(i.productName)} <span class="muted">(${i.unitPrice.toFixed(2)} c/u)</span></td><td></td><td class="r">${i.subtotal.toFixed(2)}</td></tr>`).join('') : ''}`).join('');
  const pays = st.payments.length ? `
    <h2>Abonos recibidos</h2>
    <table><thead><tr><th>Fecha</th><th>Medio</th><th>Aplicado a</th><th class="r">Monto</th></tr></thead><tbody>
    ${st.payments.map((p) => `<tr><td>${dTime(p.paidAt)}</td><td>${esc(p.parts.map((x) => methodLabel(x.method)).join(' + '))}</td>
      <td>${esc(p.allocations.map((a) => a.saleNumber ?? '').join(', '))}</td><td class="r">${money(p.amount)}</td></tr>`).join('')}
    </tbody></table>` : '';

  printA4('Estado de cuenta', `
  ${a4Header(biz, 'ESTADO DE CUENTA', `Emitido el ${dTime(st.generatedAt)}`)}
  <div class="meta">
    <div><span class="muted">Cliente:</span> <b>${esc(st.customer.name)}</b></div>
    <div><span class="muted">Compras pendientes:</span> <b>${st.sales.length}</b></div>
    ${st.customer.taxId ? `<div><span class="muted">${esc(st.customer.taxIdType ?? 'Doc.')}:</span> ${esc(st.customer.taxId)}</div>` : ''}
    ${st.customer.phone ? `<div><span class="muted">Teléfono:</span> ${esc(st.customer.phone)}</div>` : ''}
  </div>
  <table><thead><tr><th>Fecha</th><th>Ticket</th><th class="r">Venta</th><th class="r">Fiado</th><th class="r">Abonado</th><th class="r">Debe</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="6" class="muted">Sin deuda pendiente</td></tr>'}</tbody></table>
  <p class="muted" style="margin-top:6px">"Venta" es el total del ticket; "Fiado" es solo la parte que quedó a cuenta.</p>
  ${pays}
  <div class="total"><div><span>Total a pagar</span>${money(st.totals.outstanding)}</div></div>
  <div class="pay"><p><b>Puede pagar con:</b></p>${biz.payMethods.map((m) => `<p>• ${esc(m)}</p>`).join('')}
    <p class="muted">Puede pagar todo o una parte; cada abono se descuenta de las compras más antiguas.</p></div>
  <p class="foot">Este documento es un resumen de su cuenta y no es un comprobante de pago.</p>`);
}

/* ─── Recibo de abono ──────────────────────────────────────────────────── */
export interface ReceiptExtras { remaining: number; customerName: string; tendered?: number; change?: number }

export async function printDebtReceiptThermal(p: DebtPaymentGroup, x: ReceiptExtras) {
  const biz = await loadBiz();
  const body = `
  <p class="c b" style="font-size:14px">${esc(biz.name)}</p>
  ${biz.ruc ? `<p class="c">RUC ${esc(biz.ruc)}</p>` : ''}
  <div class="line"></div>
  <p class="c b">RECIBO DE PAGO DE FIADO</p>
  ${p.voidedAt ? '<p class="c b">*** ANULADO ***</p>' : ''}
  <div class="line"></div>
  <div class="row"><span>Cliente:</span><span>${esc(x.customerName)}</span></div>
  <div class="row"><span>Fecha:</span><span>${dTime(p.paidAt)}</span></div>
  ${p.cashierName ? `<div class="row"><span>Atendió:</span><span>${esc(p.cashierName)}</span></div>` : ''}
  <div class="line"></div>
  <p class="b">Pagó con:</p>
  ${p.parts.map((pt) => `<div class="row"><span>${esc(methodLabel(pt.method))}${pt.reference ? ` Op.${esc(pt.reference)}` : ''}</span><span>${money(pt.amount)}</span></div>
    ${pt.commission > 0 ? `<div class="row" style="font-size:11px"><span>  + comisión tarjeta</span><span>${pt.commission.toFixed(2)}</span></div>` : ''}`).join('')}
  ${x.tendered && x.change ? `<div class="row" style="font-size:11px"><span>Recibido ${money(x.tendered)}</span><span>Vuelto ${money(x.change)}</span></div>` : ''}
  <div class="line"></div>
  <p class="b">Aplicado a:</p>
  ${p.allocations.map((a) => `<div class="row"><span>${a.saleDate ? dShort(a.saleDate) + ' ' : ''}${esc(a.saleNumber ?? '—')}</span><span>${money(a.amount)}</span></div>`).join('')}
  <div class="line"></div>
  <div class="row b" style="font-size:13px"><span>ABONO:</span><span>${money(p.amount)}</span></div>
  ${p.commission > 0 ? `<div class="row"><span>Total cobrado (con comisión):</span><span>${money(p.amount + p.commission)}</span></div>` : ''}
  <div class="line"></div>
  <div class="row b" style="font-size:13px"><span>SALDO PENDIENTE:</span><span>${money(x.remaining)}</span></div>
  <p class="c" style="margin-top:8px">¡Gracias por su pago!</p>`;
  await printThermalHtml('Recibo de pago', body);
}

/* ─── WhatsApp ─────────────────────────────────────────────────────────── */
export function openWhatsApp(phone: string | null | undefined, text: string) {
  const digits = (phone ?? '').replace(/\D/g, '');
  const to = digits.length === 9 ? `51${digits}` : digits;
  window.open(`https://wa.me/${to}?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'set', 'oct', 'nov', 'dic'];
/** "18 dic"; si es de otro año, "18 dic 25". */
const dDay = (iso: string) => {
  const d = new Date(iso);
  const year = d.getFullYear() === new Date().getFullYear() ? '' : ` ${String(d.getFullYear()).slice(2)}`;
  return `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]}${year}`;
};

/** Tabla angosta en letra monoespaciada (```): WhatsApp solo alinea columnas así. */
function waTable(rows: Array<{ label: string; amount: number }>, total?: number) {
  const all = [{ label: 'Fecha', value: 'S/' }, ...rows.map((r) => ({ label: r.label, value: r.amount.toFixed(2) }))];
  if (total !== undefined) all.push({ label: 'TOTAL', value: total.toFixed(2) });
  const left = Math.max(...all.map((r) => r.label.length)) + 2;
  const right = Math.max(8, ...all.map((r) => r.value.length));
  const lines = all.map((r) => r.label.padEnd(left) + r.value.padStart(right));
  if (total !== undefined) lines.splice(-1, 0, '-'.repeat(left + right));
  return '```' + lines.join('\n') + '```';
}

// Sin emojis a propósito: wa.me los daña al abrir WhatsApp de escritorio.
export async function statementWhatsAppText(st: Statement) {
  const biz = await loadBiz();
  const count = st.sales.length;
  // La fecha sale una sola vez por día, así se ve qué compras van juntas.
  const days = st.sales.map((s) => dDay(s.createdAt));
  const saleRows = st.sales.map((s, i) => ({ label: days[i] === days[i - 1] ? '' : days[i], amount: s.outstanding }));
  const lines = [
    '*ESTADO DE CUENTA*',
    biz.name.trim() || 'Minimarket Marc',
    '',
    `Cliente: *${st.customer.name.trim()}*`,
    `Fecha: ${new Date(st.generatedAt).toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric' })}`,
    '',
    `*Total a pagar: ${money(st.totals.outstanding)}*`,
    count ? `${count} ${count === 1 ? 'compra pendiente' : 'compras pendientes'}` : 'Sin deuda pendiente',
    ...(count ? ['', waTable(saleRows, st.totals.outstanding)] : []),
    ...(st.payments.length ? ['', '*Abonos recibidos* (ya descontados)', waTable(st.payments.map((p) => ({ label: `${dDay(p.paidAt)} ${methodLabel(p.method)}`, amount: p.amount })))] : []),
    ...(count ? ['', '*Puede pagar con:*', ...biz.waPayMethods.map((m) => `- ${m}`)] : []),
    '',
    '¡Gracias por su preferencia!',
  ];
  return lines.join('\n');
}

export async function receiptWhatsAppText(p: DebtPaymentGroup, x: ReceiptExtras) {
  const biz = await loadBiz();
  return [
    `*${biz.name} — Recibo de pago*`,
    `Cliente: ${x.customerName}`,
    `Fecha: ${dTime(p.paidAt)}`,
    '',
    ...p.parts.map((pt) => `Pagó ${money(pt.amount)} con ${methodLabel(pt.method)}${pt.reference ? ` (Op. ${pt.reference})` : ''}${pt.commission > 0 ? ` + comisión ${money(pt.commission)}` : ''}`),
    `*Abono: ${money(p.amount)}*`,
    `Aplicado a: ${p.allocations.map((a) => a.saleNumber).filter(Boolean).join(', ')}`,
    '',
    `*Saldo pendiente: ${money(x.remaining)}*`,
    '¡Gracias por su pago!',
  ].join('\n');
}
