-- 0035: general_settings.public_base_url (Boss 2026-12-09).
-- Domain is deployment config, never hardcoded. The public base
-- URL used for links in outgoing email (invitation, password
-- reset, 2FA recovery) becomes an admin-panel setting
-- (Settings -> General) with the env APP_URL as fallback when
-- empty. Auth base URL / trusted origins stay env-only: they are
-- needed at boot before any DB read and define the security
-- boundary, so they must not be DB-writable.
ALTER TABLE "general_settings"
  ADD COLUMN IF NOT EXISTS "public_base_url" text NOT NULL DEFAULT '';
