-- Fiados: abonos con pago mixto, comisión de tarjeta, N° de operación y anulación.
ALTER TABLE "customer_debt_payments"
  ADD COLUMN "commission_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN "reference" TEXT,
  ADD COLUMN "cash_session_id" TEXT,
  ADD COLUMN "user_id" TEXT,
  ADD COLUMN "voided_at" TIMESTAMP(3),
  ADD COLUMN "voided_by_id" TEXT,
  ADD COLUMN "void_reason" TEXT;

-- Medios de pago que salen al pie del estado de cuenta (editable en Ajustes).
INSERT INTO "settings" ("id", "key", "value", "type", "group", "label", "updated_at")
VALUES (gen_random_uuid()::text, 'debt_payment_methods', 'Yape 927636433 - María Ruiz | Efectivo', 'string', 'business',
        'Medios de pago en estado de cuenta de fiados (separar con |)', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
