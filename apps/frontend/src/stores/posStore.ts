import { create } from 'zustand';

export interface CartItem {
  productId: string;
  name: string;
  barcode: string | null;
  quantity: number;
  unitPrice: number;
  originalPrice: number;
  // Para la columna "Unidad" del ticket: "kg"/"g"/"l"/"ml" si es a granel,
  // "und" si no. Ausente = se asume "und" al armar el ticket (paquetes,
  // ventas excepcionales) — sólo handleAddProduct (PosProductPanel.tsx) lo
  // llena de verdad, para el único caso donde puede no ser "und".
  unit?: string;
  discountAmount: number;
  discountPercent: number;
  subtotal: number;
  stock: number;
  // Paquete/2x1 — cuántas unidades físicas forman "1" de esta oferta. El
  // carrito debe moverse de a packSize unidades, no de a 1, o se rompe el
  // sentido de "2 por S/9" (quedaría vendiendo cantidades sueltas al precio
  // rebajado del paquete).
  packSize?: number;
  // Envase retornable — monto de garantía por unidad (0/undefined = no
  // aplica) y qué decidió el cajero para TODA la cantidad de esta línea:
  // cobrar la garantía, prestar el envase sin cobrar, o no gestionarlo esta
  // venta (undefined).
  bottleDepositUnit?: number;
  bottleDepositChoice?: 'CHARGE' | 'LOAN';
  // A quién identificar para saber a quién devolverle — nombre/apodo libre,
  // no requiere un cliente registrado (ver DebtorLabelModal en PosCart).
  bottleDepositDebtorLabel?: string;
  // Línea de paquete/caja (Product.packSize): quantity cuenta paquetes y
  // productId lleva el sufijo "#pack" (ver pos/packSale.ts).
  sellAsPack?: boolean;
  // El cajero vendió algo que el sistema da por agotado pero que sí tiene en
  // físico: sin tope de stock en el carrito, y al cobrar el backend repone lo
  // que falta con un ajuste automático de inventario.
  autoAdjust?: boolean;
  // Línea que forma parte de una promo armada (combo fijo, paquete a elegir,
  // lleva N paga M): todas las líneas con el mismo promo.key se muestran y se
  // cobran como UNA promo, y solo se cambian o quitan juntas (ver
  // pos/autoOffers.ts). Las cantidades de cada producto no se editan sueltas.
  promo?: PromoLine;
  // Descuento simple (% o S/) con el que entró la línea, para registrar el
  // uso de esa oferta.
  promotionId?: string;
}

export interface PromoLine {
  /** Identifica el grupo dentro del carrito. */
  key: string;
  /** Id de la promoción. */
  id: string;
  name: string;
  /** fixed = combo fijo o paquete de un solo producto (se suma de a uno); mix = se eligió la mezcla. */
  kind: 'fixed' | 'mix';
  /** Cuántas veces entra la promo en el grupo. */
  count: number;
  /** Lo que se cobra por todo el grupo. */
  total: number;
  /** Lo que lleva, para el carrito y el ticket: "4 Pan francés + 1 Leche". */
  detail: string;
}

export interface CartPayment {
  method: string;
  amount: number;
  // Comisión de tarjeta (POS Izipay) sobre este pago, encima de amount: en el
  // POS se le cobra al cliente amount + commissionAmount. 0/ausente = no aplica.
  commissionAmount?: number;
  reference?: string;
  cardLast4?: string;
}

// Lo que se guarda de una venta puesta "en espera" (ver heldSalesStore):
// el carrito y sus datos, sin pagos (se cobran al retomarla).
export interface CartSnapshot {
  items: CartItem[];
  customerId: string | null;
  customerName: string | null;
  documentType: string;
  globalDiscountAmount: number;
  globalDiscountPercent: number;
  couponCode: string | null;
  couponDiscountPercent: number;
  pointsToRedeem: number;
  pointsDiscountAmount: number;
  notes: string;
}

interface PosState {
  cashSessionId: string | null;
  cashRegisterId: string | null;
  items: CartItem[];
  payments: CartPayment[];
  customerId: string | null;
  customerName: string | null;
  documentType: string;
  globalDiscountAmount: number;
  globalDiscountPercent: number;
  couponCode: string | null;
  couponDiscountPercent: number;
  pointsToRedeem: number;
  pointsDiscountAmount: number;
  isCredit: boolean;
  notes: string;

  // Calculated
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  total: number;
  totalPaid: number;
  change: number;
  // Suma de comisiones de tarjeta de los pagos agregados, y lo que el
  // cliente paga en total (venta + comisión).
  totalCommission: number;
  amountToCharge: number;

  setCashSession: (sessionId: string, registerId: string) => void;
  clearCashSession: () => void;
  addItem: (item: Omit<CartItem, 'subtotal'>) => { addedQuantity: number; finalQuantity: number; capped: boolean };
  updateQuantity: (productId: string, quantity: number) => { finalQuantity: number; capped: boolean };
  /** Reemplaza todas las líneas de la promo `key` por `lines` (vacío = la quita). */
  setPromoGroup: (key: string, lines: Array<Omit<CartItem, 'subtotal'>>) => void;
  renameItem: (productId: string, name: string) => void;
  setBottleDepositChoice: (productId: string, choice: 'CHARGE' | 'LOAN' | null, debtorLabel?: string) => void;
  updateDiscount: (productId: string, discountAmount: number, discountPercent: number) => void;
  removeItem: (productId: string) => void;
  setCustomer: (id: string | null, name: string | null) => void;
  setDocumentType: (type: string) => void;
  setGlobalDiscount: (amount: number, percent: number) => void;
  setCoupon: (code: string | null, percent: number) => void;
  setPointsRedemption: (points: number, discountAmount: number) => void;
  setIsCredit: (isCredit: boolean) => void;
  setNotes: (notes: string) => void;
  addPayment: (payment: CartPayment) => void;
  removePayment: (index: number) => void;
  clearCart: () => void;
  getSnapshot: () => CartSnapshot;
  restoreSnapshot: (snap: CartSnapshot) => void;
}

function calcItemSubtotal(item: Omit<CartItem, 'subtotal'>): number {
  const effectivePrice = item.unitPrice - item.discountAmount;
  return Math.max(0, effectivePrice * item.quantity);
}

function recalcTotals(
  items: CartItem[],
  globalDiscountAmount: number,
  globalDiscountPercent: number,
  payments: CartPayment[],
  couponDiscountPercent = 0,
  pointsDiscountAmount = 0,
) {
  const subtotal = items.reduce((sum, i) => sum + i.subtotal, 0);
  const manualDiscount = globalDiscountAmount > 0
    ? globalDiscountAmount
    : (subtotal * globalDiscountPercent) / 100;
  const couponDiscount = (subtotal * couponDiscountPercent) / 100;
  const discountAmount = manualDiscount + couponDiscount + pointsDiscountAmount;
  const discountedSubtotal = subtotal - discountAmount;
  // IGV incluido en el precio de venta (precio con IGV)
  const taxAmount = discountedSubtotal - discountedSubtotal / 1.18;
  const total = discountedSubtotal;
  const totalPaid = payments.reduce((s, p) => s + p.amount, 0);
  const change = Math.max(0, totalPaid - total);
  const totalCommission = payments.reduce((s, p) => s + (p.commissionAmount ?? 0), 0);
  const amountToCharge = total + totalCommission;
  return { subtotal, discountAmount, taxAmount, total, totalPaid, change, totalCommission, amountToCharge };
}

export const usePosStore = create<PosState>()((set, get) => ({
  cashSessionId: null,
  cashRegisterId: null,
  items: [],
  payments: [],
  customerId: null,
  customerName: null,
  documentType: 'TICKET',
  globalDiscountAmount: 0,
  globalDiscountPercent: 0,
  couponCode: null,
  couponDiscountPercent: 0,
  pointsToRedeem: 0,
  pointsDiscountAmount: 0,
  isCredit: false,
  notes: '',
  subtotal: 0,
  discountAmount: 0,
  taxAmount: 0,
  total: 0,
  totalPaid: 0,
  change: 0,
  totalCommission: 0,
  amountToCharge: 0,

  clearCashSession: () => set({ cashSessionId: null, cashRegisterId: null }),

  setCashSession: (sessionId, registerId) => {
    set({ cashSessionId: sessionId, cashRegisterId: registerId });
  },

  addItem: (newItem) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount } = get();
    const existing = items.find((i) => i.productId === newItem.productId);
    const currentQty = existing?.quantity ?? 0;
    // El stock que llega en newItem siempre es el más fresco (recién leído del
    // catálogo), así que es la referencia — nunca dejar que la cantidad final
    // lo supere, sea un ítem nuevo o uno que ya estaba en el carrito.
    const noCap = !!(newItem.autoAdjust || existing?.autoAdjust);
    const finalQty = noCap ? currentQty + newItem.quantity : Math.min(currentQty + newItem.quantity, newItem.stock);

    if (finalQty <= currentQty) {
      return { addedQuantity: 0, finalQuantity: currentQty, capped: true };
    }

    let updatedItems: CartItem[];
    if (existing) {
      updatedItems = items.map((i) =>
        i.productId === newItem.productId
          ? { ...i, quantity: finalQty, stock: newItem.stock, autoAdjust: noCap || undefined, subtotal: calcItemSubtotal({ ...i, quantity: finalQty }) }
          : i,
      );
    } else {
      const item: CartItem = { ...newItem, quantity: finalQty, subtotal: calcItemSubtotal({ ...newItem, quantity: finalQty }) };
      updatedItems = [...items, item];
    }

    set({ items: updatedItems, ...recalcTotals(updatedItems, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount) });
    return { addedQuantity: finalQty - currentQty, finalQuantity: finalQty, capped: finalQty < currentQty + newItem.quantity };
  },

  updateQuantity: (productId, quantity) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount } = get();
    if (quantity <= 0) {
      const updatedItems = items.filter((i) => i.productId !== productId);
      set({ items: updatedItems, ...recalcTotals(updatedItems, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount) });
      return { finalQuantity: 0, capped: false };
    }
    const item = items.find((i) => i.productId === productId);
    const finalQty = item && !item.autoAdjust ? Math.min(quantity, item.stock) : quantity;
    const updatedItems = items.map((i) =>
      i.productId === productId
        ? { ...i, quantity: finalQty, subtotal: calcItemSubtotal({ ...i, quantity: finalQty }) }
        : i,
    );
    set({ items: updatedItems, ...recalcTotals(updatedItems, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount) });
    return { finalQuantity: finalQty, capped: finalQty < quantity };
  },

  setPromoGroup: (key, lines) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount } = get();
    const at = items.findIndex((i) => i.promo?.key === key);
    const rest = items.filter((i) => i.promo?.key !== key);
    const fresh = lines.map((l) => ({ ...l, subtotal: calcItemSubtotal(l) }));
    const pos = at < 0 ? rest.length : items.slice(0, at).filter((i) => i.promo?.key !== key).length;
    const updatedItems = [...rest.slice(0, pos), ...fresh, ...rest.slice(pos)];
    set({ items: updatedItems, ...recalcTotals(updatedItems, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount) });
  },

  renameItem: (productId, name) => {
    const { items } = get();
    set({ items: items.map((i) => (i.productId === productId ? { ...i, name } : i)) });
  },

  setBottleDepositChoice: (productId, choice, debtorLabel) => {
    const { items } = get();
    set({ items: items.map((i) => (i.productId === productId
      ? { ...i, bottleDepositChoice: choice ?? undefined, bottleDepositDebtorLabel: choice ? (debtorLabel ?? i.bottleDepositDebtorLabel) : undefined }
      : i)) });
  },

  updateDiscount: (productId, discountAmount, discountPercent) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount } = get();
    const updatedItems = items.map((i) => {
      if (i.productId !== productId) return i;
      const effDiscount = discountAmount > 0 ? discountAmount : (i.originalPrice * discountPercent) / 100;
      const unitPrice = Math.max(0, i.originalPrice - effDiscount);
      return {
        ...i,
        discountAmount: effDiscount,
        discountPercent,
        unitPrice,
        subtotal: calcItemSubtotal({ ...i, unitPrice, discountAmount: 0, discountPercent: 0 }),
      };
    });
    set({ items: updatedItems, ...recalcTotals(updatedItems, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount) });
  },

  removeItem: (productId) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount } = get();
    const updatedItems = items.filter((i) => i.productId !== productId);
    set({ items: updatedItems, ...recalcTotals(updatedItems, globalDiscountAmount, globalDiscountPercent, payments, couponDiscountPercent, pointsDiscountAmount) });
  },

  setCustomer: (id, name) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments } = get();
    // El cupón y los puntos quedan validados para un cliente específico — si
    // cambia o se quita el cliente, dejan de ser válidos para esta venta.
    set({ customerId: id, customerName: name, couponCode: null, couponDiscountPercent: 0,
      pointsToRedeem: 0, pointsDiscountAmount: 0,
      ...recalcTotals(items, globalDiscountAmount, globalDiscountPercent, payments, 0, 0) });
  },

  setDocumentType: (type) => set({ documentType: type }),

  setGlobalDiscount: (amount, percent) => {
    const { items, payments, couponDiscountPercent, pointsDiscountAmount } = get();
    set({ globalDiscountAmount: amount, globalDiscountPercent: percent, ...recalcTotals(items, amount, percent, payments, couponDiscountPercent, pointsDiscountAmount) });
  },

  setCoupon: (code, percent) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments } = get();
    // Excluyente con los puntos — solo un mecanismo de descuento por venta.
    set({ couponCode: code, couponDiscountPercent: percent, pointsToRedeem: 0, pointsDiscountAmount: 0,
      ...recalcTotals(items, globalDiscountAmount, globalDiscountPercent, payments, percent, 0) });
  },

  setPointsRedemption: (points, discountAmount) => {
    const { items, globalDiscountAmount, globalDiscountPercent, payments } = get();
    // Excluyente con el cupón — solo un mecanismo de descuento por venta.
    set({ pointsToRedeem: points, pointsDiscountAmount: discountAmount, couponCode: null, couponDiscountPercent: 0,
      ...recalcTotals(items, globalDiscountAmount, globalDiscountPercent, payments, 0, discountAmount) });
  },

  setIsCredit: (isCredit) => set({ isCredit }),

  setNotes: (notes) => set({ notes }),

  addPayment: (payment) => {
    const { payments, items, globalDiscountAmount, globalDiscountPercent, couponDiscountPercent, pointsDiscountAmount } = get();
    const updated = [...payments, payment];
    set({ payments: updated, ...recalcTotals(items, globalDiscountAmount, globalDiscountPercent, updated, couponDiscountPercent, pointsDiscountAmount) });
  },

  removePayment: (index) => {
    const { payments, items, globalDiscountAmount, globalDiscountPercent, couponDiscountPercent, pointsDiscountAmount } = get();
    const updated = payments.filter((_, i) => i !== index);
    set({ payments: updated, ...recalcTotals(items, globalDiscountAmount, globalDiscountPercent, updated, couponDiscountPercent, pointsDiscountAmount) });
  },

  getSnapshot: () => {
    const s = get();
    return {
      items: s.items, customerId: s.customerId, customerName: s.customerName, documentType: s.documentType,
      globalDiscountAmount: s.globalDiscountAmount, globalDiscountPercent: s.globalDiscountPercent,
      couponCode: s.couponCode, couponDiscountPercent: s.couponDiscountPercent,
      pointsToRedeem: s.pointsToRedeem, pointsDiscountAmount: s.pointsDiscountAmount, notes: s.notes,
    };
  },

  restoreSnapshot: (snap) => {
    set({
      ...snap,
      payments: [],
      isCredit: false,
      ...recalcTotals(snap.items, snap.globalDiscountAmount, snap.globalDiscountPercent, [], snap.couponDiscountPercent, snap.pointsDiscountAmount),
    });
  },

  clearCart: () => {
    set({
      items: [],
      payments: [],
      customerId: null,
      customerName: null,
      documentType: 'TICKET',
      globalDiscountAmount: 0,
      globalDiscountPercent: 0,
      couponCode: null,
      couponDiscountPercent: 0,
      pointsToRedeem: 0,
      pointsDiscountAmount: 0,
      isCredit: false,
      notes: '',
      subtotal: 0,
      discountAmount: 0,
      taxAmount: 0,
      total: 0,
      totalPaid: 0,
      change: 0,
      totalCommission: 0,
      amountToCharge: 0,
    });
  },
}));
