-- Consignatario: a nombre de quién (DNI) sale el comprobante de la compra.
-- Las personas se cargan directo en la base, no en el código.
CREATE TABLE "consignees" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "document_number" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consignees_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "consignees_document_number_key" ON "consignees"("document_number");

ALTER TABLE "purchase_orders" ADD COLUMN "consignee_id" TEXT;

CREATE INDEX "purchase_orders_consignee_id_idx" ON "purchase_orders"("consignee_id");

ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_consignee_id_fkey" FOREIGN KEY ("consignee_id") REFERENCES "consignees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
