-- 0040: retention indexes (salvage of the unlanded 2026-11-27
-- OD-01 batch; its other two indexes landed in 0032).
--
-- The retention sweep deletes aged rows every cron tick:
--   audit_logs           created_at  < now - 365d
--   tracking_events      created_at  < now - 90d
--   outbox_events        terminal status AND
--                        COALESCE(processed_at, created_at) < now - 90d
--   idempotency_records  expires_at  < now - 30d
--
-- None of those predicates had a supporting index (existing
-- audit_logs indexes carry created_at only as a trailing column),
-- so each bounded delete seq-scans. These indexes make every
-- retention delete index-driven.
--
-- Idempotent (IF NOT EXISTS) and reversible (DROP INDEX).
CREATE INDEX IF NOT EXISTS "idx_audit_logs_created_at" ON "audit_logs" ("created_at");
CREATE INDEX IF NOT EXISTS "idx_tracking_events_created_at" ON "tracking_events" ("created_at");
CREATE INDEX IF NOT EXISTS "idx_outbox_events_status_processed" ON "outbox_events" ("status", "processed_at");
CREATE INDEX IF NOT EXISTS "idx_idempotency_records_expires_at" ON "idempotency_records" ("expires_at");
