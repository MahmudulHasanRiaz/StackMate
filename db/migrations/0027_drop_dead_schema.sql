-- 0027 — Drop dead schema (OD-09, 2026-11-28).
--
-- Why: audit-verified dead schema — tables/columns that are never read
-- or written by any code or test, hold no real data, and only add
-- confusion + migration burden. Decided as OD-09 (DB-13 in the Database
-- Design & Data Model Specification, §26 "Open Decisions").
--
-- Dropped tables (7):
--   subscription_events ............ never read/written; its outbound FKs
--                                    (subscription_id, related_order_id,
--                                    actor_user_id, + the 0023 SQL-only
--                                    related_invoice_id FK) and the 0021
--                                    index idx_subscription_events_
--                                    subscription_id die with the table.
--                                    Migration 0023's conditional FK block
--                                    for this table becomes dead but is
--                                    guarded/harmless — old migrations are
--                                    NEVER edited.
--   license_validation_logs ........ never read/written (licensing
--                                    service explicitly writes no row);
--                                    dropped FIRST because it holds an
--                                    FK to product_integration_profiles
--                                    (ON DELETE SET NULL).
--   product_releases ............... never read/written; 0021 index
--                                    idx_product_releases_product_id dies
--                                    with the table.
--   notifications .................. the DB TABLE only. The
--                                    modules/notifications/ service and
--                                    the OD-08 email flow are LIVE and
--                                    untouched — they never used this table.
--   order_adjustments .............. never read/written.
--   tracking_deliveries ............ never read/written; 0021 index
--                                    idx_tracking_deliveries_event_id dies
--                                    with the table.
--   product_integration_profiles ... never read/written; dropped only
--                                    after its two inbound FKs are gone
--                                    (license_validation_logs above, and
--                                    the licenses FK below).
--
-- Dropped FK (1):
--   licenses_integration_profile_id_fkey (licenses.integration_profile_id
--   REFERENCES product_integration_profiles(id) ON DELETE RESTRICT,
--   created inline in 0000 so the name is Postgres auto-generated).
--   The COLUMN itself is deliberately KEPT (nullable uuid, no FK):
--   the service never supplies a value (always NULL in practice) BUT
--   apps/api/src/platform/db/drizzle-store.ts has a nullability guard
--   referencing it, and that file is owned by the pending LV-03 push
--   batch — dropping the column would mix batches. Recorded as the
--   OD-09 remainder in the DB spec (§26 DB-13).
--
-- Dropped columns (3) — never read/written, no index/FK/default:
--   customers.archived_at, products.archived_at,
--   product_packages.archived_at. NOTE: `status === "archived"` in code
--   is the status enum, NOT this column — the enum is untouched.
--
-- All DDL is idempotent (DROP ... IF EXISTS), so re-running is safe.
-- Migrations 0000–0026 are NOT edited.

-- 1. license_validation_logs FIRST — removes its FK to
--    product_integration_profiles (ON DELETE SET NULL).
DROP TABLE IF EXISTS "license_validation_logs";

-- 2. The other dead tables (no inbound FKs to any of them).
DROP TABLE IF EXISTS "subscription_events";
DROP TABLE IF EXISTS "product_releases";
DROP TABLE IF EXISTS "notifications";
DROP TABLE IF EXISTS "order_adjustments";
DROP TABLE IF EXISTS "tracking_deliveries";

-- 3. The licenses -> product_integration_profiles FK, then the table.
ALTER TABLE "licenses" DROP CONSTRAINT IF EXISTS "licenses_integration_profile_id_fkey";
DROP TABLE IF EXISTS "product_integration_profiles";

-- 4. Dead archived_at columns.
ALTER TABLE "customers" DROP COLUMN IF EXISTS "archived_at";
ALTER TABLE "products" DROP COLUMN IF EXISTS "archived_at";
ALTER TABLE "product_packages" DROP COLUMN IF EXISTS "archived_at";
