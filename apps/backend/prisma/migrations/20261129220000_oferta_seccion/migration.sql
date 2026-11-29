-- Sección de cada oferta en la tienda y el POS (una sola por oferta).
ALTER TABLE "promotions" ADD COLUMN "section" VARCHAR(40);
