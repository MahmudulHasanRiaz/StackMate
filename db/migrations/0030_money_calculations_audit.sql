-- Money/calculations audit fix round (B1/B2/B3/B10).
-- Expand-only: new columns are nullable or defaulted, so the previous
-- code keeps running against this schema; deploy applies this before
-- the new code (ADR-0002).

-- B3: per-currency credit balances. The legacy credit_balance_minor
-- column was currency-blind and displayed as BDT everywhere, so
-- existing balances are BDT by definition. It stays as the BDT
-- mirror for existing readers.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_balances" jsonb NOT NULL DEFAULT '{}'::jsonb;
UPDATE "customers"
SET "credit_balances" = jsonb_build_object('BDT', "credit_balance_minor")
WHERE "credit_balance_minor" > 0 AND "credit_balances" = '{}'::jsonb;

-- B2: setup-fee snapshot per order line (charged once per line).
-- NULL = legacy row whose unit may blend amount+setup. Historical
-- rows are NOT rewritten (their totals were actually charged); for
-- quantity=1 rows the split is unambiguous and still foots, so only
-- those are backfilled. Renewals unblend legacy rows via the linked
-- package price at runtime.
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "setup_fee_minor" bigint;
UPDATE "order_items" oi
SET "setup_fee_minor" = pp."setup_fee_minor",
    "unit_amount_minor" = pp."amount_minor"
FROM "package_prices" pp
WHERE oi."package_price_id" = pp."id"
  AND oi."quantity" = 1
  AND pp."setup_fee_minor" > 0
  AND oi."unit_amount_minor" = pp."amount_minor" + pp."setup_fee_minor"
  AND oi."setup_fee_minor" IS NULL;

-- B1: credit applied alongside a transaction + the portion that
-- settled the order (excess became credit). NULL applied = legacy
-- row, paid computation falls back to amount_minor.
ALTER TABLE "payment_transactions" ADD COLUMN IF NOT EXISTS "credit_applied_minor" bigint NOT NULL DEFAULT 0;
ALTER TABLE "payment_transactions" ADD COLUMN IF NOT EXISTS "applied_to_order_minor" bigint;

-- B1/B4: refund split — portion reversing order-paid vs unspent
-- credit. Legacy refunds backfill as fully from-order (the old
-- allocation drew order-paid first; exact split is unrecoverable).
ALTER TABLE "payment_refunds" ADD COLUMN IF NOT EXISTS "from_order_minor" bigint;
ALTER TABLE "payment_refunds" ADD COLUMN IF NOT EXISTS "from_credit_minor" bigint;
UPDATE "payment_refunds"
SET "from_order_minor" = "amount_minor", "from_credit_minor" = 0
WHERE "from_order_minor" IS NULL;

-- B10: expenses amount was 32-bit integer while every other money
-- column is bigint (overflow above ~21M BDT in poisha).
ALTER TABLE "expenses" ALTER COLUMN "amount_minor" TYPE bigint;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_items_setup_fee_minor_check') THEN
    ALTER TABLE "order_items" ADD CONSTRAINT "order_items_setup_fee_minor_check"
      CHECK ("setup_fee_minor" IS NULL OR "setup_fee_minor" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_transactions_credit_applied_minor_check') THEN
    ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_credit_applied_minor_check"
      CHECK ("credit_applied_minor" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_transactions_applied_to_order_minor_check') THEN
    ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_applied_to_order_minor_check"
      CHECK ("applied_to_order_minor" IS NULL OR "applied_to_order_minor" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_refunds_from_order_minor_check') THEN
    ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_from_order_minor_check"
      CHECK ("from_order_minor" IS NULL OR "from_order_minor" >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_refunds_from_credit_minor_check') THEN
    ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_from_credit_minor_check"
      CHECK ("from_credit_minor" IS NULL OR "from_credit_minor" >= 0);
  END IF;
END $$;
