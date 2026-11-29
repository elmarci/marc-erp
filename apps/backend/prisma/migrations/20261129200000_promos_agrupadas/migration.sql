-- Promos agrupadas: cada línea de venta / pedido web sabe a qué promo
-- pertenece, para mostrarla como una sola línea y validar combos.
ALTER TABLE "sale_items" ADD COLUMN "promotion_id" TEXT;
ALTER TABLE "sale_items" ADD COLUMN "promo_group" VARCHAR(64);
ALTER TABLE "sale_items" ADD COLUMN "promo_count" INTEGER;

ALTER TABLE "store_order_items" ADD COLUMN "promotion_id" TEXT;
ALTER TABLE "store_order_items" ADD COLUMN "promo_group" VARCHAR(64);
ALTER TABLE "store_order_items" ADD COLUMN "promo_count" INTEGER;

ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_promotion_id_fkey" FOREIGN KEY ("promotion_id") REFERENCES "promotions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
