import { useState } from 'react'
import { motion } from 'framer-motion'
import { Minus, Plus, X, ShoppingBag, PackageCheck } from 'lucide-react'
import { toast } from 'sonner'
import type { Offer } from '../api'
import { useCartStore } from '../cartStore'
import { useBackClose } from '../lib/useBackClose'
import { thumb } from '../lib/thumb'
import { allocate, isGroupPromo, promoCount, promoTotal, unitsPerPromo, type PromoDef } from '../lib/promoMath'

type PackInfo = { totalQty: number; totalPrice: number; hint: string; fixed: boolean; unitWord: string }

// Precio normal de cada producto tal como entra en la promo: la unidad, o el
// paquete/caja si la promo es sobre el paquete (ej. six pack de Mike's).
export function promoUnit(entry: Offer['products'][number]) {
  const p = entry.product
  const pack = entry.asPack && p.packSize && p.packPrice != null
    ? { size: p.packSize, price: Number(p.packPrice), label: p.packLabel || 'Paquete' } : null
  return {
    price: pack ? pack.price : Number(p.salePrice),
    units: pack ? pack.size : 1,
    name: pack ? `${p.name} (${pack.label} x${pack.size})` : p.name,
    label: pack?.label ?? null,
  }
}

const promoDef = (offer: Offer): PromoDef => ({
  type: offer.type, value: Number(offer.value), buyQuantity: offer.buyQuantity, getQuantity: offer.getQuantity,
  products: offer.products.map(e => ({ productId: e.product.id, quantity: e.quantity || 1 })),
})

// Tres clases de promo armada (ver lib/promoMath.ts):
//   - COMBO = combo FIJO: cada producto con su cantidad, nada que elegir.
//     Antes la tienda dejaba elegir "6 de cualquiera" y se llevaban 6 del
//     más caro; ahora se agrega tal cual está armado.
//   - BUNDLE_PRICE = paquete A ELEGIR: N unidades (o N six packs) por S/ X,
//     mezclando entre los productos de la lista.
//   - BUY_X_GET_Y = lleva N paga M, también a elegir.
export function getPackInfo(offer: Offer): PackInfo | null {
  if (offer.products.length === 0 || !isGroupPromo(offer.type)) return null
  const def = promoDef(offer)
  const totalQty = unitsPerPromo(def)
  if (totalQty <= 0) return null
  const label = offer.products.every(e => e.asPack) ? promoUnit(offer.products[0]).label : null
  const unitWord = label ? label.toLowerCase() : 'unidades'
  if (offer.type === 'COMBO') {
    return { totalQty, totalPrice: Number(offer.value), fixed: true, unitWord, hint: `Incluye: ${comboDetail(offer)}` }
  }
  if (offer.type === 'BUNDLE_PRICE') {
    return { totalQty, totalPrice: Number(offer.value), fixed: false, unitWord, hint: `Elige ${totalQty} ${unitWord} como quieras, por S/ ${Number(offer.value).toFixed(2)} en total` }
  }
  const buy = offer.buyQuantity ?? 2
  const firstPrice = promoUnit(offer.products[0]).price
  return { totalQty, totalPrice: Math.round(firstPrice * buy * 100) / 100, fixed: false, unitWord, hint: `Elige ${totalQty} ${unitWord}: pagas ${buy} y las demás van gratis (las de menor precio)` }
}

export function comboDetail(offer: Offer) {
  return offer.products.map(e => `${(e.quantity || 1) > 1 ? `${e.quantity} ` : ''}${promoUnit(e).name}`).join(' + ')
}

// Arma las líneas de carrito de la promo repartiendo su precio total entre lo
// elegido, al céntimo (promoMath.allocate): la suma da siempre el precio de
// la promo. El precio que cuenta de verdad lo decide el servidor.
function buildBundleEntries(offer: Offer, quantities: Record<string, number>) {
  const picks = offer.products
    .filter(({ product }) => (quantities[product.id] ?? 0) > 0)
    .map(e => ({ productId: e.product.id, qty: quantities[e.product.id], price: promoUnit(e).price, entry: e }))
  const count = promoCount(promoDef(offer), picks)
  if (count === null) return null
  const total = promoTotal(promoDef(offer), picks, count)
  const lines = allocate(total, picks)
  // Una línea por producto (el carrito no repite ids): precio promedio.
  const entries = picks.map(k => {
    const sub = lines.filter(l => l.productId === k.productId).reduce((s, l) => s + l.unitPrice * l.qty, 0)
    return {
      product: {
        id: `bundle-${offer.id}-${k.productId}`,
        name: promoUnit(k.entry).name,
        salePrice: sub / k.qty,
        currentStock: 99,
        imageUrl: k.entry.product.imageUrl,
        barcode: null,
        category: { id: '', name: '' },
        description: null,
      },
      quantity: k.qty,
    }
  })
  return { entries, total, count }
}

// Nada que elegir: un combo fijo, o un paquete de un solo producto (ej.
// "Pack Aceite x2"). Se agregan directo al carrito, sin abrir el selector.
export function canAutoAddPack(offer: Offer): boolean {
  return getPackInfo(offer) !== null && (offer.type === 'COMBO' || offer.products.length === 1)
}

export function autoAddPack(offer: Offer, addBundle: ReturnType<typeof useCartStore.getState>['addBundle']): boolean {
  const pack = getPackInfo(offer)
  if (!pack || !canAutoAddPack(offer)) return false
  const quantities = offer.type === 'COMBO'
    ? Object.fromEntries(offer.products.map(e => [e.product.id, e.quantity || 1]))
    : { [offer.products[0].product.id]: pack.totalQty }
  const built = buildBundleEntries(offer, quantities)
  if (!built) return false
  addBundle(built.entries, { label: offer.storeBadge ?? offer.name, totalPrice: built.total, totalQty: pack.totalQty })
  return true
}

export function AddOfferModal({ offer, onClose }: { offer: Offer; onClose: () => void }) {
  const { addItem, addBundle, openCart } = useCartStore()
  useBackClose(true, onClose)
  const pack = getPackInfo(offer)
  // HAPPY_HOUR también es % de descuento (con ventana horaria aparte que ya
  // filtra el backend) — se trata igual que un descuento simple para que el
  // modal no quede con el botón bloqueado para siempre por no encajar en
  // ningún caso.
  const isDiscount = offer.type === 'PERCENTAGE_DISCOUNT' || offer.type === 'FIXED_DISCOUNT' || offer.type === 'HAPPY_HOUR'

  // Si hay tantos productos como unidades pide el paquete (el caso más común:
  // 3 sabores para un "3 x S/15"), se arranca con 1 de cada uno — ya queda
  // listo para agregar de una, y el cliente igual puede ajustar antes.
  // Un combo fijo ya viene armado: sus cantidades no se pueden cambiar.
  const [quantities, setQuantities] = useState<Record<string, number>>(() => {
    if (pack?.fixed) return Object.fromEntries(offer.products.map(e => [e.product.id, e.quantity || 1]))
    const startAtOne = pack && offer.products.length === pack.totalQty
    return Object.fromEntries(offer.products.map(({ product }) => [product.id, startAtOne ? 1 : 0]))
  })

  const totalSelected = Object.values(quantities).reduce((a, b) => a + b, 0)
  const setQty = (productId: string, qty: number) => setQuantities(prev => ({ ...prev, [productId]: Math.max(0, qty) }))

  const canConfirm = isDiscount ? totalSelected > 0 : Boolean(pack) && totalSelected === pack!.totalQty
  // Total real de lo elegido (en "lleva 3 paga 2" depende de la mezcla).
  const liveTotal = pack && totalSelected === pack.totalQty ? buildBundleEntries(offer, quantities)?.total ?? pack.totalPrice : pack?.totalPrice ?? 0

  const handleConfirm = () => {
    const chosen = offer.products.filter(({ product }) => (quantities[product.id] ?? 0) > 0)
    if (chosen.length === 0) return

    if (isDiscount) {
      chosen.forEach(({ product }) => {
        const original = Number(product.salePrice)
        const finalPrice = offer.type === 'FIXED_DISCOUNT'
          ? Math.max(0, Math.round((original - offer.value) * 100) / 100)
          : Math.round(original * (1 - offer.value / 100) * 100) / 100 // % — también el default de HAPPY_HOUR
        addItem({
          id: product.id, name: product.name, salePrice: finalPrice, currentStock: 99,
          imageUrl: product.imageUrl, barcode: null, category: { id: '', name: '' }, description: null,
        }, quantities[product.id])
      })
    } else if (pack) {
      // Se guardan agrupadas bajo `bundle` (addBundle, no addItem): el
      // carrito las muestra como una sola promo y no se pueden cambiar
      // sueltas. Pedir la misma promo dos veces suma otro grupo.
      const built = buildBundleEntries(offer, quantities)
      if (!built) return
      addBundle(built.entries, { label: offer.storeBadge ?? offer.name, totalPrice: built.total, totalQty: pack.totalQty })
    }

    toast.success(`${offer.name} agregado al carrito`, { action: { label: 'Ver carrito', onClick: openCart } })
    onClose()
  }

  return (
    <motion.div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-paper-ink/50 backdrop-blur-sm p-4"
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      onClick={onClose}>
      <motion.div className="w-full max-w-sm bg-white border border-paper-line rounded-3xl shadow-2xl max-h-[85vh] flex flex-col"
        initial={{ y: 40, opacity: 0, scale: 0.96 }} animate={{ y: 0, opacity: 1, scale: 1 }} exit={{ y: 24, opacity: 0, scale: 0.97 }}
        transition={{ type: 'spring', stiffness: 340, damping: 28 }}
        onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-paper-line shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <PackageCheck className="h-4.5 w-4.5 text-brand-green-600 shrink-0" />
            <p className="font-bold text-paper-ink text-sm truncate">{offer.name}</p>
          </div>
          <button onClick={onClose} className="h-7 w-7 bg-paper-surface hover:bg-paper-line rounded-full flex items-center justify-center transition-colors shrink-0">
            <X className="h-3.5 w-3.5 text-paper-ink-soft" />
          </button>
        </div>

        {pack && (
          <p className="text-xs text-paper-ink-soft px-4 pt-3">{pack.hint}</p>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {offer.products.map((entry) => {
            const { product } = entry
            const qty = quantities[product.id] ?? 0
            const atPackLimit = Boolean(pack) && totalSelected >= pack!.totalQty
            return (
              <div key={product.id} className="flex items-center gap-3 bg-paper-surface rounded-xl p-2.5">
                {product.imageUrl ? (
                  <img src={thumb(product.imageUrl, 160)} alt={product.name} loading="lazy" decoding="async" className="h-12 w-12 rounded-lg object-cover shrink-0 bg-white border border-paper-line" />
                ) : (
                  <div className="h-12 w-12 rounded-lg bg-white border border-paper-line shrink-0 flex items-center justify-center">
                    <ShoppingBag className="h-5 w-5 text-paper-ink-ghost" />
                  </div>
                )}
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-sm text-paper-ink line-clamp-2 leading-tight">{pack ? promoUnit(entry).name : product.name}</p>
                  {!pack && <p className="text-xs text-paper-ink-ghost mt-0.5">S/ {Number(product.salePrice).toFixed(2)}</p>}
                </div>
                {pack?.fixed ? (
                  <span className="shrink-0 rounded-full bg-white border border-paper-line px-2.5 py-1 text-sm font-bold text-paper-ink tabular-nums">x{qty}</span>
                ) : (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button onClick={() => setQty(product.id, qty - 1)} disabled={qty === 0}
                    className="h-7 w-7 bg-white hover:bg-paper-line disabled:opacity-30 border border-paper-line rounded-full flex items-center justify-center transition-colors">
                    <Minus className="h-3 w-3 text-paper-ink-soft" />
                  </button>
                  <span className="w-5 text-center text-sm font-bold text-paper-ink">{qty}</span>
                  <button onClick={() => setQty(product.id, qty + 1)} disabled={atPackLimit}
                    className="h-7 w-7 bg-brand-green-600 hover:bg-brand-green-700 disabled:opacity-30 text-white rounded-full flex items-center justify-center transition-colors">
                    <Plus className="h-3 w-3" />
                  </button>
                </div>
                )}
              </div>
            )
          })}
        </div>

        <div className="p-4 border-t border-paper-line shrink-0 space-y-3">
          {pack ? (
            <p className={`text-center text-sm font-bold ${totalSelected === pack.totalQty ? 'text-brand-green-700' : 'text-paper-ink-soft'}`}>
              {pack.fixed ? 'Combo armado' : `${totalSelected} / ${pack.totalQty} ${pack.unitWord} elegidas`}
              {totalSelected === pack.totalQty && ` · S/ ${liveTotal.toFixed(2)} en total`}
            </p>
          ) : (
            <p className="text-center text-sm text-paper-ink-soft">{totalSelected} unidad{totalSelected === 1 ? '' : 'es'} elegida{totalSelected === 1 ? '' : 's'}</p>
          )}
          <button onClick={handleConfirm} disabled={!canConfirm}
            className="w-full py-3 bg-brand-green-600 hover:bg-brand-green-700 disabled:opacity-40 disabled:hover:bg-brand-green-600 text-white font-bold rounded-xl flex items-center justify-center gap-2 transition-colors">
            <ShoppingBag className="h-4 w-4" />Agregar al carrito
          </button>
        </div>
      </motion.div>
    </motion.div>
  )
}
