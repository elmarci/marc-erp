// Liquidación completa en PDF (cada compra con sus productos) y su envío por
// WhatsApp junto al mensaje corto.
import type { RowInput } from 'jspdf-autotable';
import { dShort, dTime, loadBiz, methodLabel, money, openWhatsApp, qty, statementWhatsAppText, type Statement } from './debtDocs';

// Documento sobrio: tinta y grises; el único color es el del logo.
type Rgb = [number, number, number];
const INK: Rgb = [25, 28, 33];
const MUTED: Rgb = [105, 110, 118];
const LINE: Rgb = [205, 208, 213];
const SOFT: Rgb = [245, 245, 246];

// Las fuentes propias del PDF solo traen letras latinas: un emoji en el nombre
// de un producto saldría como símbolos raros.
const latin = (s: string) => s.replace(/[–—]/g, '-').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '').trim();

async function loadLogo(): Promise<HTMLImageElement | null> {
  const img = new Image();
  img.src = '/marc-logo.png';
  try { await img.decode(); return img; } catch { return null; }
}

export async function buildStatementPdf(st: Statement): Promise<File> {
  const [{ jsPDF }, { autoTable }, biz, logo] = await Promise.all([
    import('jspdf'), import('jspdf-autotable'), loadBiz(), loadLogo(),
  ]);
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const M = 14;
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const lastY = () => (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;
  const text = (s: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: Rgb; right?: boolean } = {}) => {
    doc.setFont('helvetica', o.bold ? 'bold' : 'normal').setFontSize(o.size ?? 9.5).setTextColor(...(o.color ?? INK));
    doc.text(latin(s), x, y, { align: o.right ? 'right' : 'left' });
  };

  const rule = (y: number, strong = false) => {
    doc.setDrawColor(...(strong ? INK : LINE)).setLineWidth(strong ? 0.4 : 0.2).line(M, y, W - M, y);
  };

  // Encabezado: negocio a la izquierda, documento a la derecha
  let y = M;
  if (logo) {
    const h = 12;
    doc.addImage(logo, 'PNG', M, y, (logo.naturalWidth / logo.naturalHeight) * h, h, undefined, 'FAST');
  } else text(biz.name.trim() || 'Minimarket Marc', M, y + 7, { size: 13, bold: true });
  text('Estado de cuenta', W - M, y + 5.5, { size: 15, bold: true, right: true });
  text('Detalle de compras pendientes', W - M, y + 10.5, { size: 8.5, color: MUTED, right: true });
  y += 17;
  const about = [biz.ruc.trim() && `RUC ${biz.ruc.trim()}`, biz.address.trim(), biz.phone.trim() && `Tel. ${biz.phone.trim()}`].filter(Boolean).join(' · ');
  if (about) { text(about, M, y, { size: 8, color: MUTED }); y += 4; }
  rule(y, true);

  // Datos del cliente en dos columnas
  y += 6.5;
  const COL = W / 2 + 6;
  const fact = (label: string, value: string, x: number, fy: number, vx: number) => {
    text(label, x, fy, { size: 8.5, color: MUTED });
    text(value, vx, fy, { size: 9.5, bold: true });
  };
  const left: Array<[string, string]> = [['Cliente', st.customer.name]];
  if (st.customer.taxId) left.push([st.customer.taxIdType ?? 'Doc.', st.customer.taxId]);
  if (st.customer.phone) left.push(['Teléfono', st.customer.phone]);
  const facts: Array<[string, string]> = [['Emitido', dTime(st.generatedAt)], ['Compras pendientes', String(st.sales.length)]];
  if (st.sales.length) facts.push(['Periodo', `${dShort(st.sales[0].createdAt)} al ${dShort(st.sales[st.sales.length - 1].createdAt)}`]);
  left.forEach(([l, v], i) => fact(l, v, M, y + i * 5.5, M + 18));
  facts.forEach(([l, v], i) => fact(l, v, COL, y + i * 5.5, COL + 34));
  y += Math.max(left.length, facts.length) * 5.5;

  // Resumen de la cuenta
  y += 1;
  const cells: Array<[string, string]> = [
    ['Total fiado', money(st.totals.credit)], ['Abonado', money(st.totals.paidOnCredit)], ['Total a pagar', money(st.totals.outstanding)],
  ];
  const cw = (W - 2 * M) / cells.length;
  doc.setDrawColor(...LINE).setLineWidth(0.2).rect(M, y, W - 2 * M, 15);
  cells.forEach(([l, v], i) => {
    const x = M + i * cw;
    if (i) doc.line(x, y, x, y + 15);
    text(l, x + 4, y + 5.5, { size: 8.5, color: MUTED });
    text(v, x + 4, y + 11.5, { size: i === cells.length - 1 ? 13 : 11, bold: i === cells.length - 1 });
  });
  y += 24;

  const base = {
    theme: 'plain' as const, margin: { left: M, right: M, top: M, bottom: 18 },
    styles: { font: 'helvetica', fontSize: 9, textColor: INK, cellPadding: { top: 1.2, bottom: 1.2, left: 2, right: 2 }, lineColor: LINE },
    headStyles: { fontStyle: 'bold' as const, fontSize: 8, textColor: MUTED, lineWidth: { top: 0.3, bottom: 0.3 }, lineColor: INK },
  };
  const right = { halign: 'right' as const };

  // Compras: número, fecha y ticket; debajo sus productos y lo que se debe
  if (st.sales.length) {
    text('Detalle de compras', M, y, { size: 10.5, bold: true });
    const columnStyles = {
      0: { cellWidth: 11 }, 2: { ...right, cellWidth: 20 }, 3: { ...right, cellWidth: 25 }, 4: { ...right, cellWidth: 28 },
    };
    const head: RowInput[] = [['N.º', 'Producto', { content: 'Cant.', styles: right }, { content: 'P. unit. S/', styles: right }, { content: 'Importe S/', styles: right }]];
    y += 3;
    // Una tabla por compra, para que ninguna quede partida entre dos hojas
    // (salvo que sola no entre en una).
    st.sales.forEach((s, n) => {
      const atOnce = s.totalAmount - s.creditAmount;
      const reduced = atOnce > 0.009 || s.paidOnCredit > 0.009;
      const muted = { ...right, textColor: MUTED };
      const sum = (label: string, value: string): RowInput => [{ content: label, colSpan: 4, styles: muted }, { content: value, styles: muted }];
      // Si no entra en lo que queda de hoja, pasa a la siguiente con sus títulos.
      const lines = 1 + (s.items ?? []).reduce((t, i) => t + Math.ceil(i.productName.length / 45), 0) + (reduced ? 3 : 0);
      const newPage = n > 0 && y + lines * 6.1 > H - 18;
      if (newPage) { doc.addPage(); y = M; }
      const band = { fontStyle: 'bold' as const, fillColor: SOFT };
      autoTable(doc, {
        ...base, startY: y, columnStyles, head, pageBreak: 'avoid',
        showHead: n === 0 || newPage ? 'everyPage' : 'never',
        body: [
          [{ content: String(n + 1), styles: band }, { content: `${dShort(s.createdAt)}   Ticket ${latin(s.saleNumber)}`, colSpan: 2, styles: band },
            { content: 'Debe', styles: { ...band, ...right } }, { content: s.outstanding.toFixed(2), styles: { ...band, ...right } }],
          ...(s.items ?? []).map((i): RowInput => ['', latin(i.productName), qty(i.quantity), i.unitPrice.toFixed(2), i.subtotal.toFixed(2)]),
          ...(reduced ? [sum('Total de la compra', s.totalAmount.toFixed(2))] : []),
          ...(atOnce > 0.009 ? [sum('Pagado al comprar', `-${atOnce.toFixed(2)}`)] : []),
          ...(s.paidOnCredit > 0.009 ? [sum('Abonado', `-${s.paidOnCredit.toFixed(2)}`)] : []),
        ],
      });
      y = lastY() + 1;
    });
    y += 2;
  }

  const room = (need: number) => { if (y + need > H - 18) { doc.addPage(); y = M + 4; } };
  room(14);
  rule(y, true);
  text('Total a pagar', M + 2, y + 6.5, { size: 11, bold: true });
  text(money(st.totals.outstanding), W - M - 2, y + 6.5, { size: 12, bold: true, right: true });
  rule(y + 10, true);
  y += 19;

  if (st.payments.length) {
    room(24);
    text('Abonos recibidos (ya descontados)', M, y, { size: 10.5, bold: true });
    autoTable(doc, {
      ...base, startY: y + 3,
      head: [['Fecha', 'Medio de pago', { content: 'Monto S/', styles: right }]],
      columnStyles: { 0: { cellWidth: 30 }, 2: right },
      bodyStyles: { lineWidth: { bottom: 0.2 } },
      body: st.payments.map((p) => [dShort(p.paidAt), latin(p.parts.map((x) => methodLabel(x.method)).join(' + ')), p.amount.toFixed(2)]),
    });
    y = lastY() + 10;
  }

  if (st.sales.length) {
    room(6 + biz.waPayMethods.length * 5);
    text('Medios de pago', M, y, { size: 10.5, bold: true });
    y += 1;
    for (const m of biz.waPayMethods) { y += 5; text(m, M, y); }
  }

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    text('Resumen de su cuenta. No es un comprobante de pago.', M, H - 8, { size: 8, color: MUTED });
    text(`Página ${i} de ${pages}`, W - M, H - 8, { size: 8, color: MUTED, right: true });
  }

  const slug = st.customer.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'cliente';
  const day = dShort(st.generatedAt).replace(/\//g, '-');
  return new File([doc.output('blob')], `Estado-de-cuenta-${slug}-${day}.pdf`, { type: 'application/pdf' });
}

export interface StatementMessage { text: string; file: File }

export async function prepareStatementMessage(st: Statement): Promise<StatementMessage> {
  const [text, file] = await Promise.all([statementWhatsAppText(st), buildStatementPdf(st)]);
  return { text, file };
}

/** Un enlace wa.me no puede llevar archivos. En el celular se usa el menú de
    compartir (PDF + mensaje); en la PC se descarga el PDF y se abre el chat. */
export async function sendStatementWhatsApp(phone: string | null | undefined, { text, file }: StatementMessage): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const mobile = /Android|iPhone|iPad/i.test(navigator.userAgent);
  if (mobile && navigator.canShare?.({ files: [file] })) {
    // Respaldo: algunas versiones de WhatsApp descartan el texto al recibir un archivo.
    navigator.clipboard?.writeText(text).catch(() => undefined);
    try {
      await navigator.share({ files: [file], text });
      return 'shared';
    } catch (e) {
      if ((e as DOMException).name === 'AbortError') return 'cancelled';
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  openWhatsApp(phone, text);
  return 'downloaded';
}
