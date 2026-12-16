-- 0033 — Audit Round C M5/M6/L1/L2/L3: cross-column CHECKs, scoped /
-- case-insensitive uniques, singleton CHECKs, one-default-address,
-- api_tokens.created_by uuid -> text.
--
-- Data safety: every CHECK is added NOT VALID and then VALIDATEd, so
-- a legacy row that violates an invariant fails this migration
-- LOUDLY (naming the constraint) instead of being silently skipped
-- or silently accepted. Functional uniques pre-check for
-- case-insensitive duplicates and raise an actionable error; no row
-- is merged or deleted by this migration except duplicate
-- is_default address flags (newest kept — see L2 below).
-- Customer contacts: the global unique (kind, normalized_value) is
-- DELIBERATE (dedupe across customers is a product rule) and is NOT
-- changed here.

-- L3: staff user ids are text (users.id); api_tokens.created_by was
-- uuid, so a real staff id could not be stored. Widen to text.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'api_tokens'
      AND column_name = 'created_by' AND data_type = 'uuid'
  ) THEN
    ALTER TABLE "api_tokens" ALTER COLUMN "created_by" TYPE text USING "created_by"::text;
  END IF;
END $$;

-- M6 pre-checks: fail with a clear message if case-insensitive
-- duplicates already exist (operator must merge them first).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "users" GROUP BY lower("email") HAVING count(*) > 1) THEN
    RAISE EXCEPTION '0033: users.email has case-insensitive duplicates; merge them before re-running';
  END IF;
  IF EXISTS (SELECT 1 FROM "site_domains" GROUP BY lower("domain") HAVING count(*) > 1) THEN
    RAISE EXCEPTION '0033: site_domains.domain has case-insensitive duplicates; merge them before re-running';
  END IF;
  IF EXISTS (SELECT 1 FROM "products" GROUP BY lower("slug") HAVING count(*) > 1) THEN
    RAISE EXCEPTION '0033: products.slug has case-insensitive duplicates; merge them before re-running';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "expense_categories"
    GROUP BY "parent_id", lower("name") HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION '0033: expense_categories has duplicate (parent_id, lower(name)); rename before re-running';
  END IF;
END $$;

-- M6: case-insensitive uniques (functional indexes; the existing
-- case-sensitive uniques stay as the exact-match guard).
CREATE UNIQUE INDEX IF NOT EXISTS "uq_users_email_lower" ON "users" (lower("email"));
CREATE UNIQUE INDEX IF NOT EXISTS "uq_site_domains_domain_lower" ON "site_domains" (lower("domain"));
CREATE UNIQUE INDEX IF NOT EXISTS "uq_products_slug_lower" ON "products" (lower("slug"));

-- M6: expense category names are unique per parent (case-insensitive),
-- not globally — "Office / Stationery" and "Home / Stationery" must
-- coexist. Drop the old global name unique, add two partial uniques
-- (NULL parent cannot join a plain composite unique).
ALTER TABLE "expense_categories" DROP CONSTRAINT IF EXISTS "expense_categories_name_key";
DROP INDEX IF EXISTS "expense_categories_name_key";
CREATE UNIQUE INDEX IF NOT EXISTS "uq_expense_categories_root_name_lower"
  ON "expense_categories" (lower("name")) WHERE "parent_id" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "uq_expense_categories_parent_name_lower"
  ON "expense_categories" ("parent_id", lower("name")) WHERE "parent_id" IS NOT NULL;

-- L2: at most one default address per (customer, address_type).
-- Existing duplicates: keep the newest (updated_at, created_at, id),
-- clear the flag on the rest — no address row is deleted.
UPDATE "customer_addresses" a SET "is_default" = false
WHERE a."is_default" = true
  AND EXISTS (
    SELECT 1 FROM "customer_addresses" b
    WHERE b."customer_id" = a."customer_id"
      AND b."address_type" = a."address_type"
      AND b."is_default" = true
      AND (b."updated_at", b."created_at", b."id") > (a."updated_at", a."created_at", a."id")
  );
CREATE UNIQUE INDEX IF NOT EXISTS "uq_customer_addresses_one_default"
  ON "customer_addresses" ("customer_id", "address_type") WHERE "is_default" = true;

-- L1: singleton settings rows must use id = 'default'.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['general_settings','smtp_settings','backup_settings','reminder_settings','storage_settings']
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=t) THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_singleton_default_check');
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK ("id" = ''default'') NOT VALID', t, t || '_singleton_default_check');
      EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', t, t || '_singleton_default_check');
    END IF;
  END LOOP;
END $$;

-- M5: cross-column CHECKs. Invariants verified against the service
-- layer (packages/contracts money.ts, payments/service.ts):
--   orders/order_items/invoices footing, invoice paid+due=total,
--   refund split sums to amount, installment paid <= amount,
--   transaction credit/applied portions within amount,
--   period/validity windows ordered.
DO $$
DECLARE
  spec record;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('orders', 'orders_total_footing_check',
       '"total_minor" = "subtotal_minor" - "discount_minor" + "tax_minor" AND "discount_minor" <= "subtotal_minor"'),
      ('order_items', 'order_items_line_footing_check',
       '"line_subtotal_minor" = "unit_amount_minor" * "quantity" + "setup_fee_minor" AND "line_total_minor" = "line_subtotal_minor" - "line_discount_minor" + "line_tax_minor" AND "line_discount_minor" <= "line_subtotal_minor"'),
      ('invoices', 'invoices_total_footing_check',
       '"total_minor" = "subtotal_minor" - "discount_minor" + "tax_minor" AND "amount_paid_minor" + "amount_due_minor" = "total_minor"'),
      ('invoice_items', 'invoice_items_line_check',
       '"line_amount_minor" >= 0 AND "tax_amount_minor" >= 0 AND "quantity" > 0'),
      ('payment_refunds', 'payment_refunds_split_check',
       '("from_order_minor" IS NULL OR "from_order_minor" >= 0) AND ("from_credit_minor" IS NULL OR "from_credit_minor" >= 0) AND (("from_order_minor" IS NULL AND "from_credit_minor" IS NULL) OR COALESCE("from_order_minor",0) + COALESCE("from_credit_minor",0) = "amount_minor")'),
      ('order_installments', 'order_installments_paid_check',
       '"paid_amount_minor" >= 0 AND "paid_amount_minor" <= "amount_minor"'),
      ('payment_transactions', 'payment_transactions_portions_check',
       'COALESCE("credit_applied_minor",0) >= 0 AND COALESCE("applied_to_order_minor",0) >= 0 AND COALESCE("credit_applied_minor",0) + COALESCE("applied_to_order_minor",0) <= "amount_minor"'),
      ('subscription_periods', 'subscription_periods_window_check',
       '"period_end" > "period_start"'),
      ('subscriptions', 'subscriptions_period_window_check',
       '("current_period_start" IS NULL OR "current_period_end" IS NULL OR "current_period_end" > "current_period_start") AND ("cancelled_at" IS NULL OR "ended_at" IS NULL OR "ended_at" >= "cancelled_at")'),
      ('licenses', 'licenses_validity_window_check',
       '("expires_at" IS NULL OR "valid_from" IS NULL OR "expires_at" > "valid_from") AND ("grace_until" IS NULL OR "expires_at" IS NULL OR "grace_until" >= "expires_at")'),
      ('package_prices', 'package_prices_validity_window_check',
       '("valid_from" IS NULL OR "valid_until" IS NULL OR "valid_until" > "valid_from")'),
      ('payment_methods', 'payment_methods_validity_window_check',
       '("valid_from" IS NULL OR "valid_until" IS NULL OR "valid_until" > "valid_from")')
    ) AS v(tbl, con, expr)
  LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=spec.tbl) THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', spec.tbl, spec.con);
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID', spec.tbl, spec.con, spec.expr);
      EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', spec.tbl, spec.con);
    END IF;
  END LOOP;
END $$;
