-- 0039: configurable licence domain limit (Boss 2026-12-19).
--
-- 0038 made max_domains per-licence but derived it from the activation
-- limit. The limit is now configurable at three levels, most specific
-- wins: licence override (licenses.max_domains, 0038) > package
-- override (product_packages.max_domains, NULL = inherit) > product
-- default (products.default_max_domains). Order creation snapshots the
-- resolved per-unit value onto order_items.max_domains_snapshot (like
-- activation_limit_snapshot); licence issuance multiplies by quantity,
-- capped at 10000 (the unlimited sentinel). Manual grants without an
-- explicit max_domains use the product default.
--
-- Backfill preserves today's behaviour exactly: product default =
-- default_activation_limit (capped 10000), package override = NULL
-- (inherit), order-item snapshot = activation_limit_snapshot (capped).
-- Expand-only: column defaults cover old-code inserts during the
-- migration-before-code window; new code always writes the values.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "default_max_domains" integer NOT NULL DEFAULT 1;
UPDATE "products" SET "default_max_domains" = LEAST(GREATEST("default_activation_limit", 1), 10000);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_default_max_domains_check') THEN
    ALTER TABLE "products" ADD CONSTRAINT "products_default_max_domains_check"
      CHECK ("default_max_domains" >= 1 AND "default_max_domains" <= 10000);
  END IF;
END $$;

ALTER TABLE "product_packages" ADD COLUMN IF NOT EXISTS "max_domains" integer;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_packages_max_domains_check') THEN
    ALTER TABLE "product_packages" ADD CONSTRAINT "product_packages_max_domains_check"
      CHECK ("max_domains" IS NULL OR ("max_domains" >= 1 AND "max_domains" <= 10000));
  END IF;
END $$;

ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "max_domains_snapshot" integer NOT NULL DEFAULT 1;
UPDATE "order_items" SET "max_domains_snapshot" = LEAST(GREATEST("activation_limit_snapshot", 1), 10000);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_items_max_domains_snapshot_check') THEN
    ALTER TABLE "order_items" ADD CONSTRAINT "order_items_max_domains_snapshot_check"
      CHECK ("max_domains_snapshot" >= 1 AND "max_domains_snapshot" <= 10000);
  END IF;
END $$;
