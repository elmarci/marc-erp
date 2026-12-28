// Liquidación completa en PDF (cada compra con sus productos) y su envío por
// WhatsApp junto al mensaje corto.
import { dShort, dTime, loadBiz, methodLabel, money, openWhatsApp, qty, statementWhatsAppText, type Statement } from './debtDocs';

const BLUE: [number, number, number] = [35, 90, 183];
const INK: [number, number, number] = [15, 23, 42];
const MUTED: [number, number, number] = [100, 116, 139];
const SOFT: [number, number, number] = [241, 245, 251];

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
  const text = (s: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: [number, number, number]; right?: boolean } = {}) => {
    doc.setFont('helvetica', o.bold ? 'bold' : 'normal').setFontSize(o.size ?? 9.5).setTextColor(...(o.color ?? INK));
    doc.text(latin(s), x, y, { align: o.right ? 'right' : 'left' });
  };

  // Encabezado
  let y = M;
  if (logo) {
    const h = 14;
    doc.addImage(logo, 'PNG', M, y, (logo.naturalWidth / logo.naturalHeight) * h, h, undefined, 'FAST');
    y += h + 5;
  } else y += 5;
  text('ESTADO DE CUENTA', W - M, M + 6, { size: 15, bold: true, color: BLUE, right: true });
  text(`Emitido el ${dTime(st.generatedAt)}`, W - M, M + 11.5, { size: 8.5, color: MUTED, right: true });
  text(biz.name.trim() || 'Minimarket Marc', M, y, { size: 11, bold: true });
  const about = [biz.ruc.trim() && `RUC ${biz.ruc.trim()}`, biz.address.trim(), biz.phone.trim() && `Tel. ${biz.phone.trim()}`].filter(Boolean).join(' · ');
  if (about) { y += 4.5; text(about, M, y, { size: 8.5, color: MUTED }); }
  y += 4;
  doc.setDrawColor(...BLUE).setLineWidth(0.8).line(M, y, W - M, y);

  // Cliente y total
  y += 6;
  doc.setFillColor(...SOFT).rect(M, y, W - 2 * M, 19, 'F');
  text('Cliente', M + 4, y + 6, { size: 8.5, color: MUTED });
  text(st.customer.name, M + 4, y + 11.5, { size: 12, bold: true });
  text([st.customer.taxId && `${st.customer.taxIdType ?? 'Doc.'} ${st.customer.taxId}`, `${st.sales.length} ${st.sales.length === 1 ? 'compra pendiente' : 'compras pendientes'}`].filter(Boolean).join(' · '),
    M + 4, y + 16, { size: 8.5, color: MUTED });
  text('Total a pagar', W - M - 4, y + 6, { size: 8.5, color: MUTED, right: true });
  text(money(st.totals.outstanding), W - M - 4, y + 13.5, { size: 17, bold: true, color: BLUE, right: true });
  y += 25;

  const base = {
    theme: 'plain' as const, margin: { left: M, right: M, bottom: 16 },
    styles: { font: 'helvetica', fontSize: 9, textColor: INK, cellPadding: { top: 1.3, bottom: 1.3, left: 2, right: 2 } },
    headStyles: { fontStyle: 'bold' as const, fontSize: 8.5, textColor: 255, fillColor: BLUE },
    rowPageBreak: 'avoid' as const,
  };
  const right = { halign: 'right' as const };

  // Compras: una franja por compra y debajo sus productos
  if (st.sales.length) {
    autoTable(doc, {
      ...base, startY: y,
      head: [['Producto', { content: 'Cant.', styles: right }, { content: 'P. unit.', styles: right }, { content: 'Importe', styles: right }]],
      columnStyles: { 1: { ...right, cellWidth: 20 }, 2: { ...right, cellWidth: 25 }, 3: { ...right, cellWidth: 28 } },
      body: st.sales.flatMap((s) => {
        const atOnce = s.totalAmount - s.creditAmount;
        const band = { fillColor: SOFT, fontStyle: 'bold' as const };
        const note = (label: string, value: string) => [
          { content: label, colSpan: 3, styles: { ...right, textColor: MUTED } }, { content: value, styles: { ...right, textColor: MUTED } },
        ];
        return [
          [{ content: `${dShort(s.createdAt)}   ${latin(s.saleNumber)}`, colSpan: 2, styles: band },
            { content: `Debe ${money(s.outstanding)}`, colSpan: 2, styles: { ...band, ...right, textColor: BLUE } }],
          ...(s.items ?? []).map((i) => [latin(i.productName), qty(i.quantity), i.unitPrice.toFixed(2), i.subtotal.toFixed(2)]),
          ...(atOnce > 0.009 || s.paidOnCredit > 0.009 ? [note('Total de la compra', s.totalAmount.toFixed(2))] : []),
          ...(atOnce > 0.009 ? [note('Pagado al comprar', `-${atOnce.toFixed(2)}`)] : []),
          ...(s.paidOnCredit > 0.009 ? [note('Abonado', `-${s.paidOnCredit.toFixed(2)}`)] : []),
        ];
      }),
    });
    y = lastY() + 3;
    doc.setDrawColor(...BLUE).setLineWidth(0.4);
  }

  const room = (need: number) => { if (y + need > H - 16) { doc.addPage(); y = M; } };
  room(12);
  if (st.sales.length) doc.line(M, y, W - M, y);
  text('TOTAL A PAGAR', M + 2, y + 7, { size: 11, bold: true });
  text(money(st.totals.outstanding), W - M - 2, y + 7, { size: 13, bold: true, color: BLUE, right: true });
  y += 16;

  if (st.payments.length) {
    room(24);
    text('Abonos recibidos (ya descontados)', M, y, { size: 10.5, bold: true });
    autoTable(doc, {
      ...base, startY: y + 2.5,
      head: [['Fecha', 'Medio de pago', { content: 'Monto', styles: right }]],
      columnStyles: { 2: right },
      body: st.payments.map((p) => [dShort(p.paidAt), latin(p.parts.map((x) => methodLabel(x.method)).join(' + ')), money(p.amount)]),
    });
    y = lastY() + 9;
  }

  if (st.sales.length) {
    room(8 + biz.waPayMethods.length * 5);
    text('Puede pagar con:', M, y, { size: 10.5, bold: true });
    for (const m of biz.waPayMethods) { y += 5; text(`· ${m}`, M + 2, y); }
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
