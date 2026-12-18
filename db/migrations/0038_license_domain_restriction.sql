-- 0038: licence domain restriction (Boss 2026-12-19).
--
-- Per licence: max_domains distinct domains. Optional pre-registered
-- domains (license_domains.source='pre_registered') lock the licence
-- to exactly that set; with none pre-registered, the first
-- max_domains activation domains auto-register (source='auto') and
-- the next domain is blocked (DOMAIN_LIMIT_REACHED /
-- DOMAIN_NOT_REGISTERED). www.example.com == example.com (one leading
-- www. stripped in normalization); other subdomains are own domains;
-- development hosts (localhost, *.localhost, 127.0.0.0/8, ::1,
-- *.local, *.test) never consume a slot and are never stored here.
--
-- Migration-safe defaults for existing licences (incl. LIC-40001,
-- activation_limit 1): max_domains = activation_limit (the 10000
-- unlimited-activation sentinel maps to 10000 domains), and each
-- distinct domain on an ACTIVE activation is seeded as an
-- auto-registered domain so a running installation keeps validating
-- after deploy without re-activating. Seeding normalizes like the
-- service (lowercase, strip one www., strip trailing dot) and skips
-- development hosts; active activations never exceed activation_limit,
-- so seeded rows never exceed max_domains. Admin reset clears the
-- seeded/auto rows. Expand-only: old code ignores the new
-- column/table (column default 1 covers old-code inserts during the
-- migration-before-code window; new code always writes max_domains).
ALTER TABLE "licenses" ADD COLUMN IF NOT EXISTS "max_domains" integer NOT NULL DEFAULT 1;
UPDATE "licenses" SET "max_domains" = LEAST(GREATEST("activation_limit", 1), 10000);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'licenses_max_domains_check') THEN
    ALTER TABLE "licenses" ADD CONSTRAINT "licenses_max_domains_check"
      CHECK ("max_domains" >= 1 AND "max_domains" <= 10000);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "license_domains" (
  "id" uuid PRIMARY KEY,
  "license_id" uuid NOT NULL REFERENCES "licenses"("id") ON DELETE RESTRICT,
  "domain_normalized" varchar(253) NOT NULL,
  "source" text NOT NULL DEFAULT 'auto',
  "created_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
  "last_seen_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "uq_license_domains_license_domain" UNIQUE ("license_id", "domain_normalized"),
  CONSTRAINT "license_domains_source_check" CHECK ("source" IN ('pre_registered', 'auto'))
);
CREATE INDEX IF NOT EXISTS "idx_license_domains_license_created"
  ON "license_domains" ("license_id", "created_at");

-- Seed auto-registered domains from active activations (see header).
INSERT INTO "license_domains" ("id", "license_id", "domain_normalized", "source", "last_seen_at", "created_at", "updated_at")
SELECT gen_random_uuid(), seed.license_id, seed.domain_normalized, 'auto', seed.last_seen_at, now(), now()
FROM (
  SELECT a."license_id" AS license_id,
         regexp_replace(regexp_replace(lower(trim(a."domain_normalized")), '^www\.', ''), '\.+$', '') AS domain_normalized,
         max(a."last_seen_at") AS last_seen_at
  FROM "license_activations" a
  WHERE a."status" = 'active'
    AND a."domain_normalized" IS NOT NULL
    AND trim(a."domain_normalized") <> ''
  GROUP BY a."license_id",
           regexp_replace(regexp_replace(lower(trim(a."domain_normalized")), '^www\.', ''), '\.+$', '')
) seed
WHERE seed.domain_normalized <> ''
  AND seed.domain_normalized <> 'localhost'
  AND seed.domain_normalized NOT LIKE '%.localhost'
  AND seed.domain_normalized NOT LIKE '%.local'
  AND seed.domain_normalized NOT LIKE '%.test'
  AND seed.domain_normalized <> '::1'
  AND seed.domain_normalized !~ '^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$'
ON CONFLICT ("license_id", "domain_normalized") DO NOTHING;

-- 0034 RLS deny-all covers tables existing then; new table gets the
-- same treatment (app role bypasses RLS, PostgREST roles deny-all).
ALTER TABLE "license_domains" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "license_domains" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE "license_domains" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE "license_domains" FROM authenticated;
  END IF;
END $$;
