-- Registro de compras más rápido.
-- 1) El precio del proveedor guarda 4 decimales: al comprar por caja el costo
--    por unidad casi nunca es exacto a 2 (S/ 50 ÷ 24 = 2.0833).
ALTER TABLE "supplier_products" ALTER COLUMN "price" SET DATA TYPE DECIMAL(12,4);

-- 2) Cuántas unidades trae la caja de ese proveedor (se recuerda al comprar por caja).
ALTER TABLE "supplier_products" ADD COLUMN "units_per_pack" INTEGER;

-- 3) Recupera los decimales de lo ya registrado: el costo de la última compra
--    vigente, solo si redondeado coincide con el precio guardado (si no
--    coincide, alguien lo cambió a mano y se respeta).
UPDATE "supplier_products" sp
SET "price" = last."unit_cost"
FROM (
  SELECT DISTINCT ON (po."supplier_id", i."product_id")
    po."supplier_id", i."product_id", i."unit_cost"
  FROM "purchase_order_items" i
  JOIN "purchase_orders" po ON po."id" = i."purchase_order_id"
  WHERE po."voided_at" IS NULL AND i."received_qty" > 0 AND i."is_bonus" = false AND i."unit_cost" > 0
  ORDER BY po."supplier_id", i."product_id", po."created_at" DESC
) last
WHERE last."supplier_id" = sp."supplier_id"
  AND last."product_id" = sp."product_id"
  AND ROUND(last."unit_cost", 2) = sp."price";
