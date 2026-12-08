-- 0029 — Database backup management (schedule, retention, download, restore).
--
-- Why: no backup feature existed (only 2FA backup codes). Owner order:
-- automatic scheduled backups, settable retention (max count / max age,
-- older deleted), download, full management UI, and restore from an
-- uploaded backup file into a fresh installation (hosting migration:
-- download backup → new hosting + new database → upload → database is
-- wiped and fully rewritten from the backup).
--
-- Tables:
--   backups ......... one row per backup run; archive bytes live in the
--                     private R2 bucket under backups/<id>.ndjson
--                     (self-contained NDJSON: manifest + schema DDL +
--                     all public-table rows + SHA-256 checksum line).
--                     status: running | completed | failed.
--                     trigger: manual | scheduled | pre_restore.
--   backup_settings . singleton (id 'default'): schedule (daily/weekly,
--                     HH:MM Asia/Dhaka) + retention policy.
--
-- Permission `backups.manage` (deterministic UUID ...138, continuing the
-- 0000000001xx sequence after api_tokens.manage ...137): granted to
-- super_admin + admin only. Backups contain the full database, so no
-- other role may create, download, delete, or restore them.
--
-- All changes are additive and idempotent (IF NOT EXISTS /
-- ON CONFLICT DO NOTHING), so re-running is safe.
-- Migrations 0000–0028 are NOT edited.

CREATE TABLE IF NOT EXISTS "backups" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "status" text NOT NULL,
  "trigger" text NOT NULL,
  "created_by" uuid,
  "object_key" text,
  "size_bytes" bigint,
  "checksum_sha256" text,
  "table_count" integer,
  "row_count" bigint,
  "schema_version" text,
  "encrypted" boolean NOT NULL DEFAULT false,
  "file_count" integer,
  "error" text,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "completed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_backups_created_at" ON "backups" ("created_at" DESC);

CREATE TABLE IF NOT EXISTS "backup_settings" (
  "id" text PRIMARY KEY,
  "enabled" boolean NOT NULL DEFAULT true,
  "schedule_mode" text NOT NULL DEFAULT 'daily',
  "interval_minutes" integer NOT NULL DEFAULT 1440,
  "frequency" text NOT NULL DEFAULT 'daily',
  "time_of_day" text NOT NULL DEFAULT '03:00',
  "weekday" integer NOT NULL DEFAULT 5,
  "retention_max_count" integer NOT NULL DEFAULT 10,
  "retention_max_age_days" integer,
  "encryption_enabled" boolean NOT NULL DEFAULT false,
  "encryption_password_ciphertext" text,
  "last_scheduled_run_at" timestamptz,
  "updated_by" uuid,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

-- Default schedule: daily 03:00 Asia/Dhaka, keep last 10 backups.
INSERT INTO "backup_settings" ("id") VALUES ('default')
ON CONFLICT ("id") DO NOTHING;

-- --- Permission key (deterministic UUID, continuing the 0000000001xx
-- sequence after api_tokens.manage ...137) ---
INSERT INTO "permissions" ("id", "key", "description", "created_at")
VALUES
  ('00000000-0000-4000-8000-000000000138', 'backups.manage', 'Create, download, delete, schedule, and restore database backups', now())
ON CONFLICT ("id") DO NOTHING;

-- --- Grants: super_admin + admin only ---
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" = 'backups.manage'
WHERE r."key" IN ('super_admin', 'admin')
ON CONFLICT DO NOTHING;
