import { useState, useEffect, useMemo, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Camera, FileText, Plus, Repeat, ScanBarcode, X } from 'lucide-react';
import { toast } from 'sonner';
import { MoneyInput } from '@/components/ui/money-input';
import { api, getErrorMessage } from '@/services/api';
import { formatCurrency, formatCost, cn, looksLikeScannedCode, todayLimaDateString } from '@/lib/utils';
import { notifyMarginAlerts, type MarginAlert } from '@/lib/marginAlerts';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { SupplierDocFields, consigneeByDocument, emptyDoc, docPayload, docProblem, useConsignees, type SupplierDoc } from './SupplierDocuments';
import { PaymentLeg, PaymentLegsEditor, PaymentStatusPicker, legsMatch, legsSum, paymentToSend } from './payment';
import { Btn, Field, Modal, Panel, Segmented, Toggle, fieldCls, useConfirm } from '@/components/erp';
import { useFormDraft } from '@/hooks/useFormDraft';
import { LastPurchase, OrderDetail, Payer, Product, Supplier, SupplierCatalogItem } from './types';
import { DirectLineRow, ScanModePicker, SupplierCatalogPicker, scanUnits, useBarcodeScan, useLineFocus, useScanMode } from './purchaseLines';
import { addUnits, effQty, effUnitCost, newLine, type DirectLine, type LineProduct } from './lineMath';
import { decodeXml, parseInvoiceXml, type InvoiceXml } from './invoiceXml';
import { InvoiceImportModal, type ImportedInvoice } from './InvoiceImportModal';
import { MoneyBreakdown } from './MoneyBreakdown';
import { InvoicePhotoModal } from './InvoicePhotoModal';
import { QuickProductModal } from './QuickProductModal';
import { CameraScanner, isCameraScanSupported } from '@/modules/pos/CameraScanner';

export function RegisterPurchaseModal({ onClose, onCreated }: { onClose: () => void; onCreated: (order: OrderDetail) => void }) {
  const queryClient = useQueryClient();
  const [supplierId, setSupplierId] = useState('');
  const [doc, setDoc] = useState<SupplierDoc>(emptyDoc);
  const [date, setDate] = useState(() => todayLimaDateString());
  const [notes, setNotes] = useState('');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const [lines, setLines] = useState<DirectLine[]>([]);
  const [payment, setPayment] = useState<{ paid: boolean; legs: PaymentLeg[] }>({ paid: true, legs: [{ amount: 0, method: '' }] });
  // Total que figura en el papel: si no coincide con lo cargado, algo falta o está mal.
  const [paperTotal, setPaperTotal] = useState('');
  // Afecto a IGV: los costos que se escriben YA traen el IGV; solo se calcula
  // lo que va dentro para llevar la cuenta del IGV de facturas y boletas.
  const [includeTax, setIncludeTax] = useState(false);
  // Percepción: se le paga al proveedor, pero va aparte del costo.
  const [hasPerception, setHasPerception] = useState(false);
  const [perceptionInput, setPerceptionInput] = useState('');
  // "La empresa" (flujo normal, con caja) vs. un tercero que puso el dinero
  // de su bolsillo — en ese caso la compra nace pagada al proveedor y se
  // abre una deuda interna con ese pagador, sin tocar Caja General.
  const [payerMode, setPayerMode] = useState(false);
  const [payerId, setPayerId] = useState('');
  // Cuánto de esta compra financia el pagador — puede ser menos que el total
  // (pago mixto: el resto se paga al contado o queda a crédito con el proveedor).
  const [payerAmountInput, setPayerAmountInput] = useState('');
  const [showNewPayer, setShowNewPayer] = useState(false);
  const [newPayerName, setNewPayerName] = useState('');
  const [newPayerPhone, setNewPayerPhone] = useState('');

  // Borrador: si se cierra la pestaña o se recarga, la compra a medio registrar
  // se recupera al volver a abrir esta ventana.
  const draft = useFormDraft({
    name: 'purchase-register',
    label: 'tu compra sin terminar',
    data: { supplierId, doc, date, notes, lines, payment, includeTax, hasPerception, perceptionInput, payerMode, payerId, payerAmountInput, paperTotal },
    isEmpty: (d) => !d.supplierId && d.lines.length === 0,
    restore: (d) => {
      setSupplierId(d.supplierId); setDoc({ ...emptyDoc(), ...d.doc }); setDate(d.date); setNotes(d.notes);
      setLines(d.lines); setPayment(d.payment); setIncludeTax(d.includeTax); setHasPerception(d.hasPerception);
      setPerceptionInput(d.perceptionInput); setPayerMode(d.payerMode); setPayerId(d.payerId); setPayerAmountInput(d.payerAmountInput);
      setPaperTotal(d.paperTotal ?? '');
    },
  });
  const confirm = useConfirm();
  const handleCancel = async () => {
    if (lines.length > 0) {
      const r = await confirm({
        title: '¿Descartar esta compra?',
        description: `Tienes ${lines.length} producto${lines.length === 1 ? '' : 's'} cargado${lines.length === 1 ? '' : 's'} que se perderán.`,
        confirmLabel: 'Descartar', cancelLabel: 'Seguir registrando', tone: 'danger',
      });
      if (!r.ok) return;
    }
    draft.clear();
    onClose();
  };

  const { data: suppliers } = useQuery({
    queryKey: ['suppliers-all'],
    queryFn: async () => (await api.get<{ data: Supplier[] }>('/suppliers?limit=200')).data.data,
  });

  const { data: consignees } = useConsignees();

  const { data: payers } = useQuery({
    queryKey: ['payers'],
    queryFn: async () => (await api.get<{ data: Payer[] }>('/purchases/payers')).data.data,
  });

  const createPayerMutation = useMutation({
    mutationFn: () => api.post<{ data: Payer }>('/purchases/payers', { name: newPayerName, phone: newPayerPhone || undefined }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['payers'] });
      setPayerId(res.data.data.id);
      setShowNewPayer(false);
      setNewPayerName('');
      setNewPayerPhone('');
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  const { data: catalog } = useQuery({
    queryKey: ['supplier-products', supplierId],
    queryFn: async () => (await api.get<{ data: SupplierCatalogItem[] }>(`/suppliers/${supplierId}/products`)).data.data,
    enabled: !!supplierId,
  });

  const { data: lastPurchase } = useQuery({
    queryKey: ['supplier-last-purchase', supplierId],
    queryFn: async () => (await api.get<{ data: LastPurchase | null }>(`/purchases/suppliers/${supplierId}/last-purchase`)).data.data,
    enabled: !!supplierId,
  });

  // Último precio y unidades por caja de este proveedor, por producto.
  const known = useMemo(() => new Map((catalog ?? []).map(c => [c.productId, c])), [catalog]);

  // Si primero se pistolea y después se elige el proveedor, los costos que
  // nadie tocó pasan a los últimos precios de ese proveedor.
  useEffect(() => {
    if (known.size === 0) return;
    setLines(v => v.map(l => {
      const c = known.get(l.productId);
      return c && l.costTouched === false && c.price > 0
        ? { ...l, unitCost: String(c.price), packHint: c.unitsPerPack ?? l.packHint } : l;
    }));
  }, [known]);

  const { data: products, isFetching: searching } = useQuery({
    queryKey: ['products-search', debouncedSearch],
    queryFn: async () => (await api.get<{ data: Product[] }>(`/products?q=${debouncedSearch}&limit=20`)).data.data,
    enabled: debouncedSearch.length >= 2,
  });

  const { searchRef, qtyRefs, costRefs, focusLine, onQtyEnter, onCostEnter } = useLineFocus();

  const [scanMode, setScanMode] = useScanMode();

  // Lo último escaneado/agregado va siempre arriba de la lista. En "Ir a
  // cantidad" el foco pasa a Cantidad y repetir un producto solo lo sube;
  // en "Pistoleo continuo" el foco se queda en el buscador y repetirlo suma.
  const addLine = (p: LineProduct, fallbackCost: number, units = 1, fromScan = false, forceContinuous = false) => {
    const continuous = forceContinuous || scanMode === 'continuous';
    const c = known.get(p.id);
    setLines(v => {
      const existing = v.find(l => l.productId === p.id);
      const rest = v.filter(l => l.productId !== p.id);
      const line = existing
        ? (continuous ? addUnits(existing, units) : existing)
        : newLine(p, { cost: c && c.price > 0 ? c.price : fallbackCost, units, unitsPerPack: c?.unitsPerPack });
      return [line, ...rest];
    });
    if (!fromScan) setSearch('');
    if (forceContinuous) return;
    if (continuous) { searchRef.current?.focus(); return; }
    if (lines.some(l => l.productId === p.id)) toast.info(`${p.name} ya estaba en la lista — se movió arriba.`);
    focusLine(p.id);
  };

  // Códigos leídos que no están en el catálogo: se juntan aquí para crearlos
  // sin cortar el pistoleo.
  const [unknownCodes, setUnknownCodes] = useState<string[]>([]);
  const [creating, setCreating] = useState<{ name?: string; barcode?: string } | null>(null);
  const [showCamera, setShowCamera] = useState(false);

  const { handleKeyDown: handleScanKeyDown, scanCode } = useBarcodeScan(() => setSearch(''),
    p => addLine(p, Number(p.costPrice), scanUnits(p), true, showCamera), scanMode,
    code => setUnknownCodes(v => v.includes(code) ? v : [...v, code]));

  const repeatLast = () => {
    if (!lastPurchase) return;
    const have = new Set(lines.map(l => l.productId));
    const added = lastPurchase.items.filter(i => !have.has(i.product.id)).map((i): DirectLine => {
      const c = known.get(i.product.id);
      const per = c?.unitsPerPack;
      const byPack = !i.product.isBulk && !!per && Number.isInteger(i.quantity / per);
      return {
        ...newLine(i.product, { cost: c && c.price > 0 ? c.price : i.unitCost || i.product.costPrice, unitsPerPack: per }),
        isBonus: i.isBonus, quantity: String(i.quantity),
        useBulkEntry: byPack, sacks: byPack ? String(i.quantity / per!) : '', weightPerSack: byPack ? String(per) : '',
      };
    });
    setLines(v => [...v, ...added]);
    if (lines.length === 0) setIncludeTax(lastPurchase.igvIncluded);
    toast.info('Revisa cantidades y costos: se copiaron de la última compra.');
  };

  const xmlInputRef = useRef<HTMLInputElement>(null);
  const [invoice, setInvoice] = useState<InvoiceXml | null>(null);
  const [showPhoto, setShowPhoto] = useState(false);
  const { data: photoReading } = useQuery({
    queryKey: ['invoice-photo-enabled'],
    queryFn: async () => (await api.get<{ data: { enabled: boolean } }>('/purchases/invoice-photo')).data.data.enabled,
  });
  const closeInvoice = () => { invoice?.photos?.forEach(u => URL.revokeObjectURL(u)); setInvoice(null); };
  const readXml = async (file: File) => {
    try {
      if (/\.(pdf|jpe?g|png)$/i.test(file.name)) throw new Error('Ese archivo es un PDF o una foto. Se necesita el XML: pídeselo al proveedor junto con el PDF.');
      if (/\.(zip|rar)$/i.test(file.name)) throw new Error('El archivo está comprimido. Ábrelo y sube el XML que trae dentro.');
      setInvoice(parseInvoiceXml(decodeXml(await file.arrayBuffer())));
    } catch (err) { toast.error(getErrorMessage(err)); }
  };
  const importInvoice = ({ supplierId: id, invoice: x, lines: imported }: ImportedInvoice) => {
    setSupplierId(id);
    setDoc({ docType: x.docType, docSeries: x.docSeries, docNumber: x.docNumber, docIssueDate: x.docIssueDate, supplierTaxId: x.supplierRuc || suppliers?.find(s => s.id === id)?.taxId || '',
      consigneeId: consigneeByDocument(consignees, x.customerDocument)?.id ?? '' });
    setPaperTotal((x.payable + x.perception).toFixed(2));
    const ids = new Set(imported.map(l => l.productId));
    setLines(v => [...imported, ...v.filter(l => !ids.has(l.productId))]);
    setIncludeTax(x.hasIgv);
    setHasPerception(x.perception > 0);
    setPerceptionInput(x.perception > 0 ? x.perception.toFixed(2) : '');
    closeInvoice();
    toast.success('Productos cargados. Revisa, pon los vencimientos y el pago, y registra.');
  };

  const updateLine = (idx: number, patch: Partial<DirectLine>) =>
    setLines(v => v.map((l, n) => n === idx ? { ...l, ...patch } : l));
  const removeLine = (idx: number) => setLines(v => v.filter((_, n) => n !== idx));

  const goodsTotal = lines.reduce((s, l) => s + effQty(l) * effUnitCost(l), 0);
  const igvInside = includeTax ? goodsTotal - goodsTotal / 1.18 : 0;
  const perception = hasPerception ? Math.max(0, Number(perceptionInput) || 0) : 0;
  // Lo que se le paga al proveedor: mercadería (con IGV si corresponde) + percepción.
  const total = Math.round((goodsTotal + perception) * 100) / 100;
  const payMode: 'now' | 'credit' | 'payer' = payerMode ? 'payer' : payment.paid ? 'now' : 'credit';
  const setPayMode = (m: 'now' | 'credit' | 'payer') => {
    if (m === 'payer') {
      setPayerMode(true);
      setPayerAmountInput(String(total));
      if (!payers || payers.length === 0) setShowNewPayer(true);
      return;
    }
    setPayerMode(false); setPayerId(''); setShowNewPayer(false);
    setPayment(p => m === 'now'
      ? { paid: true, legs: p.legs.length ? p.legs : [{ amount: total, method: '' }] }
      : { ...p, paid: false });
  };

  const payerAmountNum = payerMode ? Math.min(Number(payerAmountInput) || 0, total) : 0;
  // Lo que no cubre el pagador se paga al contado (legs) o queda a crédito
  // con el proveedor — es el "total" contra el que corre el picker de pago.
  const payTarget = payerMode ? Math.max(0, total - payerAmountNum) : total;

  // Si solo hay una forma de pago, la mantenemos igualada al monto a cubrir
  // ahora mientras se editan las líneas o el monto del pagador — si el
  // usuario ya fraccionó el pago, no la tocamos (que ajuste él mismo).
  useEffect(() => {
    setPayment(p => p.legs.length === 1 && p.legs[0].amount !== payTarget
      ? { ...p, legs: [{ ...p.legs[0], amount: payTarget }] }
      : p);
  }, [payTarget]);

  // Lácteos, panadería, carnes y embutidos: sin fecha de vencimiento no se registra.
  const missingExpiry = lines.some(l => l.trackExpiry && effQty(l) > 0 && !l.expiryDate);

  const supplierTaxId = suppliers?.find(s => s.id === supplierId)?.taxId ?? null;
  // El RUC se llena con el del proveedor y se puede corregir.
  const pickSupplier = (id: string) => {
    setSupplierId(id);
    setDoc(d => ({ ...d, supplierTaxId: suppliers?.find(s => s.id === id)?.taxId ?? '' }));
  };
  const docIssue = docProblem(doc, supplierTaxId);
  const missingConsignee = !!consignees?.length && !doc.consigneeId;
  const paperNum = Number(paperTotal) || 0;
  const paperDiff = paperNum > 0 ? Math.round((total - paperNum) * 100) / 100 : 0;
  // Centavos de redondeo de los costos por unidad no cuentan como diferencia.
  const paperOk = Math.abs(paperDiff) <= 0.05;
  const paidNow = Math.round((payerAmountNum + (payment.paid && payTarget > 0 ? legsSum(payment.legs) : 0)) * 100) / 100;
  const canSubmit = !!supplierId && lines.length > 0 && lines.every(l => effQty(l) > 0) && !missingExpiry && !docIssue && !missingConsignee
    && (payerMode
      ? !!payerId && payerAmountNum > 0.009 && (payTarget === 0 || !payment.paid || legsMatch(payment.legs, payTarget))
      : (!payment.paid || total === 0 || legsMatch(payment.legs, total)));

  const mutation = useMutation({
    mutationFn: () => api.post<{ data: OrderDetail; marginAlerts?: MarginAlert[] }>('/purchases/direct', {
      supplierId,
      doc: docPayload(doc) ?? (doc.supplierTaxId.trim() && doc.supplierTaxId.trim() !== (supplierTaxId ?? '')
        ? { supplierTaxId: doc.supplierTaxId.trim() } : undefined),
      date: date ? new Date(`${date}T12:00:00`).toISOString() : undefined,
      notes: notes || undefined,
      includeTax,
      perceptionAmount: perception > 0 ? perception : undefined,
      payerId: payerMode ? (payerId || undefined) : undefined,
      payerAmount: payerMode ? payerAmountNum : undefined,
      items: lines.map(l => ({
        productId: l.productId,
        quantity: effQty(l),
        unitCost: effUnitCost(l),
        isBonus: l.isBonus,
        supplierSku: l.supplierSku,
        listUnitCost: l.paidUnitCost,
        unitsPerPack: l.useBulkEntry && !l.isBulk && Number.isInteger(Number(l.weightPerSack)) && Number(l.weightPerSack) >= 2 ? Number(l.weightPerSack) : undefined,
        batchNumber: l.trackExpiry && l.batchNumber ? l.batchNumber : undefined,
        expiryDate: l.trackExpiry && l.expiryDate ? new Date(`${l.expiryDate}T12:00:00`).toISOString() : undefined,
      })),
      payment: (payerMode && payTarget === 0) ? undefined : paymentToSend(payment),
    }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['purchases'] });
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['supplier-products'] });
      queryClient.invalidateQueries({ queryKey: ['supplier-last-purchase'] });
      queryClient.invalidateQueries({ queryKey: ['purchases-payable'] });
      queryClient.invalidateQueries({ queryKey: ['purchases-payable-summary'] });
      queryClient.invalidateQueries({ queryKey: ['purchases-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['payers'] });
      queryClient.invalidateQueries({ queryKey: ['treasury-balance'] });
      queryClient.invalidateQueries({ queryKey: ['cash-summary'] });
      queryClient.invalidateQueries({ queryKey: ['cash-movements'] });
      toast.success(payerMode
        ? (payTarget > 0
          ? `Compra registrada — ${formatCurrency(payerAmountNum)} financiado por el pagador, resto ${payment.paid ? 'pagado' : 'a crédito'}.`
          : 'Compra registrada — pagada al proveedor, queda pendiente reponer al pagador.')
        : payment.paid
          ? 'Compra registrada y pagada — stock, costo y caja actualizados.'
          : 'Compra registrada como crédito — queda en Cuentas por Pagar.');
      queryClient.invalidateQueries({ queryKey: ['inv-alerts-summary'] });
      queryClient.invalidateQueries({ queryKey: ['inv-margin-alerts'] });
      queryClient.invalidateQueries({ queryKey: ['inv-expiry'] });
      notifyMarginAlerts(res.data.marginAlerts);
      draft.clear();
      onCreated(res.data.data);
    },
    onError: (err) => toast.error(getErrorMessage(err)),
  });

  return (
    <Modal open onOpenChange={(v) => { if (!v) void handleCancel(); }} size="xl" keepOpen
      title="Registrar compra"
      description="Mercadería que ya llegó: actualiza stock y costo promedio de inmediato."
      footer={<>
        <div className="mr-auto flex flex-wrap items-baseline gap-x-5 gap-y-1 text-table">
          <span className="text-ink-muted">Mercadería <span className="font-medium tabular-nums text-ink">{formatCurrency(goodsTotal)}</span></span>
          {perception > 0 && <span className="text-ink-muted">Percepción <span className="font-medium tabular-nums text-ink">{formatCurrency(perception)}</span></span>}
          <span className="text-ink-muted">A pagar <span className="text-section font-semibold tabular-nums text-ink">{formatCurrency(total)}</span></span>
          {paperNum > 0 && lines.length > 0 && (paperOk
            ? <span className="font-medium text-ok-ink">Cuadra con el papel</span>
            : <span className="font-medium text-bad-ink">No cuadra: {paperDiff > 0 ? 'sobran' : 'faltan'} {formatCurrency(Math.abs(paperDiff))}</span>)}
        </div>
        <Btn onClick={() => void handleCancel()}>Cancelar</Btn>
        <Btn variant="primary" onClick={() => mutation.mutate()} loading={mutation.isPending} disabled={!canSubmit}>
          Registrar compra
        </Btn>
      </>}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-srf bg-brand/5 px-4 py-3">
          <p className="min-w-[200px] flex-1 text-table text-ink">
            {photoReading
              ? <><span className="font-medium">Tómale foto a la boleta</span> y se llenan solos el proveedor, los productos y los montos.</>
              : <><span className="font-medium">¿Tienes el XML de la factura?</span> Súbelo y se llenan solos el proveedor, los productos y los montos.</>}
          </p>
          <input ref={xmlInputRef} type="file" accept=".xml,text/xml,application/xml" className="hidden" aria-label="Archivo XML de la factura"
            onChange={e => { const f = e.target.files?.[0]; if (f) void readXml(f); e.target.value = ''; }} />
          {photoReading && <Btn variant="primary" onClick={() => setShowPhoto(true)}><Camera />Foto de la boleta</Btn>}
          <Btn onClick={() => xmlInputRef.current?.click()}><FileText />Subir XML</Btn>
        </div>

        <Panel title="Proveedor y documento" bodyClassName="flex flex-col gap-3 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Proveedor" required className="sm:col-span-2">
              <select className={fieldCls} value={supplierId} onChange={e => pickSupplier(e.target.value)}>
                <option value="">Elegir proveedor</option>
                {suppliers?.map(s => <option key={s.id} value={s.id}>{s.businessName}</option>)}
              </select>
            </Field>
            <Field label="Fecha de recepción">
              <input type="date" className={fieldCls} value={date} onChange={e => setDate(e.target.value)} />
            </Field>
          </div>
          <SupplierDocFields value={doc} onChange={setDoc} supplierTaxId={supplierTaxId} editableRuc={!!supplierId} />
          {docIssue && supplierId && <p className="text-meta text-bad-ink">{docIssue}</p>}
          {missingConsignee && lines.length > 0 && <p className="text-meta text-bad-ink">Elige el consignatario: a nombre de quién salió la compra.</p>}
        </Panel>

        <Panel title="Productos" meta={lines.length ? `${lines.length} ${lines.length === 1 ? 'producto' : 'productos'}` : undefined}
          bodyClassName="flex flex-col">
          <div className="flex flex-col gap-2 border-b border-line p-3">
            {!!lastPurchase?.items.length && (
              <Btn className="w-full justify-start sm:w-fit" onClick={repeatLast}>
                <Repeat />Repetir última compra
                <span className="font-normal text-ink-muted">
                  {new Date(lastPurchase.date).toLocaleDateString('es-PE', { day: 'numeric', month: 'short', timeZone: 'America/Lima' })} · {lastPurchase.items.length} {lastPurchase.items.length === 1 ? 'producto' : 'productos'}
                </span>
              </Btn>
            )}
            <ScanModePicker mode={scanMode} onChange={m => { setScanMode(m); searchRef.current?.focus(); }} />
            <div className="flex items-start gap-2">
            <div className="relative min-w-0 flex-1">
              <ScanBarcode className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-muted" />
              <input ref={searchRef} className={cn(fieldCls, 'pl-8')} placeholder="Buscar por nombre o escanear el código de barras"
                aria-label="Agregar producto" value={search}
                onChange={e => setSearch(e.target.value)} onKeyDown={handleScanKeyDown} />
              {products && products.length > 0 && search.length >= 2 && (
                <div className="mt-1 max-h-56 overflow-y-auto rounded-srf bg-surface p-1 shadow-[0_12px_32px_-8px_rgba(0,0,0,.18),0_0_0_1px_hsl(var(--line))]">
                  {products.map(p => (
                    <button key={p.id} type="button" onClick={() => addLine(p, Number(p.costPrice))}
                      className="flex w-full items-center justify-between gap-3 rounded-ctl px-2.5 py-2 text-left text-table hover:bg-ink/[0.05]">
                      <span className="min-w-0 truncate text-ink">{p.name}{p.isBulk && <span className="ml-1.5 text-meta text-ink-muted">granel · {p.bulkUnit}</span>}</span>
                      <span className="shrink-0 text-meta tabular-nums text-ink-muted">Stock {p.currentStock} · {formatCost(p.costPrice)}</span>
                    </button>
                  ))}
                </div>
              )}
              {products?.length === 0 && !searching && search.trim().length >= 2 && search === debouncedSearch && !looksLikeScannedCode(search) && (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-srf bg-surface-2 px-3 py-2 text-table text-ink-muted">
                  No hay ningún producto con ese nombre.
                  <Btn size="sm" onClick={() => setCreating({ name: search.trim() })}><Plus />Crear producto</Btn>
                </div>
              )}
            </div>
            {isCameraScanSupported() && (
              <Btn aria-label="Escanear con la cámara" onClick={() => setShowCamera(true)}><Camera /><span className="hidden sm:inline">Cámara</span></Btn>
            )}
            </div>
            {unknownCodes.map(code => (
              <div key={code} className="flex items-center gap-2 rounded-srf bg-surface px-3 py-2 text-table text-ink shadow-[inset_3px_0_0_hsl(var(--warn)),0_0_0_1px_hsl(var(--line))]">
                <span className="min-w-0 flex-1">El código <span className="font-mono">{code}</span> no está registrado.</span>
                <Btn size="sm" onClick={() => setCreating({ barcode: code })}><Plus />Crear producto</Btn>
                <Btn size="sm" variant="ghost" aria-label={`Ignorar ${code}`} onClick={() => setUnknownCodes(v => v.filter(c => c !== code))}><X /></Btn>
              </div>
            ))}
            {supplierId && catalog && (
              <SupplierCatalogPicker
                catalog={catalog.filter(c => !lines.find(l => l.productId === c.productId))}
                onPick={c => addLine(c.product, c.price)} />
            )}
          </div>

          {lines.length === 0 ? (
            <p className="px-4 py-8 text-center text-table text-ink-muted">Busca o escanea un producto para empezar.</p>
          ) : (
            <div className="divide-y divide-line">
              {lines.map((l, idx) => (
                <DirectLineRow key={l.productId} line={l} includeTax={includeTax}
                  lastPrice={known.get(l.productId)?.price || null}
                  onChange={(patch) => updateLine(idx, patch)} onRemove={() => removeLine(idx)}
                  qtyRef={el => { qtyRefs.current[l.productId] = el; }} costRef={el => { costRefs.current[l.productId] = el; }}
                  onQtyKeyDown={onQtyEnter(l.productId)} onCostKeyDown={onCostEnter} />
              ))}
            </div>
          )}
        </Panel>

        {lines.length > 0 && (
          <Panel title="Impuestos" bodyClassName="flex flex-col divide-y divide-line">
            <div className="flex flex-col gap-2 px-4 py-3">
              <div className="flex items-center gap-3">
                <Toggle on={includeTax} onChange={setIncludeTax} label="Afecto a IGV" />
                <span className="flex-1 text-table font-medium text-ink">Afecto a IGV</span>
                {includeTax && <span className="text-table tabular-nums text-ink-muted">IGV dentro <span className="font-medium text-ink">{formatCurrency(igvInside)}</span></span>}
              </div>
              <p className="text-meta text-ink-muted">
                {includeTax
                  ? `Los costos ya traen el IGV y no se suma nada. Base ${formatCurrency(goodsTotal - igvInside)} + IGV ${formatCurrency(igvInside)}: el IGV se acumula para tu control.`
                  : 'Márcalo si la factura o boleta trae IGV. Escribe los costos con IGV incluido.'}
              </p>
            </div>
            <div className="flex flex-col gap-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-3">
                <Toggle on={hasPerception} label="Percepción"
                  onChange={(v) => { setHasPerception(v); if (v && !perceptionInput) setPerceptionInput((Math.round(goodsTotal * 2) / 100).toFixed(2)); }} />
                <span className="flex-1 text-table font-medium text-ink">Percepción</span>
                {hasPerception && (
                  <div className="w-36">
                    <MoneyInput size="sm" min={0} value={perceptionInput} aria-label="Monto de la percepción"
                      onChange={e => setPerceptionInput(e.target.value)} />
                  </div>
                )}
              </div>
              <p className="text-meta text-ink-muted">
                {hasPerception
                  ? 'Se sugiere el 2% de la mercadería; corrígelo con lo que dice el comprobante. Se paga al proveedor pero no sube el costo de los productos.'
                  : 'Márcalo si el proveedor te cobró percepción.'}
              </p>
            </div>
          </Panel>
        )}

        {lines.length > 0 && (
          <Panel title="Pago" meta={formatCurrency(total)} bodyClassName="flex flex-col gap-3 p-4">
            <Segmented ariaLabel="¿Cómo se pagó?" value={payMode} onChange={setPayMode} className="w-full sm:w-fit"
              options={[['now', 'Pagado ahora'], ['credit', 'A crédito'], ['payer', 'Lo financió un pagador']]} />

            {payMode === 'now' && <PaymentLegsEditor total={total} legs={payment.legs} onChange={l => setPayment({ paid: true, legs: l })} />}
            {payMode === 'credit' && (
              <p className="text-meta text-ink-muted">Queda como deuda con el proveedor en "Cuentas por pagar".</p>
            )}

            {payMode === 'payer' && (
              <div className="flex flex-col gap-3">
                {!!payers?.length && !showNewPayer && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_160px]">
                    <Field label="Pagador">
                      <select className={fieldCls} value={payerId} onChange={e => setPayerId(e.target.value)}>
                        <option value="">Elegir pagador</option>
                        {payers.map(p => <option key={p.id} value={p.id}>{p.name}{p.phone ? ` · ${p.phone}` : ''}</option>)}
                      </select>
                    </Field>
                    {payerId && (
                      <Field label="Monto que puso">
                        <MoneyInput size="sm" min={0} max={total} value={payerAmountInput}
                          onChange={e => setPayerAmountInput(e.target.value)} />
                      </Field>
                    )}
                  </div>
                )}
                {showNewPayer && (
                  <div className="flex flex-col gap-2 rounded-ctl bg-surface-2 p-3 shadow-[0_0_0_1px_hsl(var(--line))]">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <Field label="Nombre" required>
                        <input className={fieldCls} value={newPayerName} onChange={e => setNewPayerName(e.target.value)} />
                      </Field>
                      <Field label="Teléfono">
                        <input className={fieldCls} placeholder="Opcional" value={newPayerPhone} onChange={e => setNewPayerPhone(e.target.value)} />
                      </Field>
                    </div>
                    <div className="flex justify-end gap-2">
                      {!!payers?.length && <Btn size="sm" variant="ghost" onClick={() => setShowNewPayer(false)}>Cancelar</Btn>}
                      <Btn size="sm" disabled={!newPayerName.trim()} loading={createPayerMutation.isPending}
                        onClick={() => createPayerMutation.mutate()}>
                        Crear pagador
                      </Btn>
                    </div>
                  </div>
                )}
                {!showNewPayer && (
                  <button type="button" className="w-fit text-meta font-medium text-brand hover:underline" onClick={() => setShowNewPayer(true)}>
                    Nuevo pagador
                  </button>
                )}
                {payerId && (
                  <p className="text-meta text-ink-muted">
                    {formatCurrency(payerAmountNum)} queda pagado al proveedor sin tocar Caja General y se abre una deuda con
                    {' '}<span className="font-medium text-ink">{payers?.find(p => p.id === payerId)?.name}</span>, que se repone
                    desde "Pagadores".
                  </p>
                )}
                {payerId && payTarget > 0 && (
                  <PaymentStatusPicker title="El resto" paid={payment.paid} legs={payment.legs} total={payTarget} onChange={setPayment} />
                )}
              </div>
            )}
          </Panel>
        )}

        {lines.length > 0 && (
          <Panel title="Resumen" bodyClassName="flex flex-col gap-3 p-4">
            <Field label="Total que dice la boleta o factura">
              <div className="w-40">
                <MoneyInput size="sm" min={0} value={paperTotal} aria-label="Total que dice la boleta o factura"
                  onChange={e => setPaperTotal(e.target.value)} />
              </div>
            </Field>
            <MoneyBreakdown rows={[
              ['Subtotal', goodsTotal - igvInside],
              ['IGV', includeTax ? igvInside : null],
              ['Percepción', perception],
              ['Total a pagar', total],
              ['Monto pagado', paidNow],
            ]} check={paperNum > 0 ? { label: 'Total del papel', value: total, expected: paperNum, tolerance: 0.05 } : undefined} />
          </Panel>
        )}

        <Field label="Notas">
          <input className={fieldCls} value={notes} onChange={e => setNotes(e.target.value)} placeholder="Opcional" />
        </Field>
      </div>

      {showCamera && (
        <CameraScanner onClose={() => setShowCamera(false)} onDetected={scanCode}
          summary={{ hint: 'Apunta al código. Cada lectura suma a la compra.', text: `${lines.length} ${lines.length === 1 ? 'producto' : 'productos'} en la compra` }} />
      )}
      {creating && (
        <QuickProductModal initialName={creating.name} initialBarcode={creating.barcode} onClose={() => setCreating(null)}
          onCreated={p => {
            setUnknownCodes(v => v.filter(c => c !== creating.barcode));
            setCreating(null);
            addLine(p, 0);
          }} />
      )}
      {showPhoto && <InvoicePhotoModal onClose={() => setShowPhoto(false)} onRead={(x) => { setShowPhoto(false); setInvoice(x); }} />}
      {invoice && <InvoiceImportModal invoice={invoice} suppliers={suppliers ?? []} onClose={closeInvoice} onImport={importInvoice} />}
    </Modal>
  );
}
