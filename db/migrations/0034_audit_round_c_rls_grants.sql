-- 0034 — Audit Round C S1: RLS deny-all + revoke public grants.
--
-- StackMate never serves data through PostgREST: every query runs as
-- the app's Postgres/service role (Hyperdrive origin), which bypasses
-- RLS (table owner / BYPASSRLS). Enabling RLS with NO policies makes
-- the anon/authenticated PostgREST roles deny-all on every table, so
-- a leaked anon key cannot read or write business data. Grants to
-- PUBLIC/anon/authenticated are revoked for the same reason.
--
-- OPERATOR LIVE CHECK (required once per environment, see
-- docs/operations/PRODUCTION-CHECKLIST.md): confirm the app role is
-- unaffected BEFORE relying on this —
--   SELECT current_user,
--          (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user);
--   SELECT count(*) FROM pg_tables
--    WHERE schemaname='public' AND rowsecurity = false;  -- expect 0
-- If the app ever connects as a non-owner role without BYPASSRLS,
-- this migration would deny its queries; do not switch the app role
-- without adding explicit policies first.

DO $$
DECLARE
  r record;
  has_anon boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon');
  has_auth boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
  FOR r IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tablename);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', r.tablename);
    IF has_anon THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', r.tablename);
    END IF;
    IF has_auth THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', r.tablename);
    END IF;
  END LOOP;
  -- Sequences (serial ids) get the same treatment.
  FOR r IN
    SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public'
  LOOP
    EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC', r.sequence_name);
    IF has_anon THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM anon', r.sequence_name);
    END IF;
    IF has_auth THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM authenticated', r.sequence_name);
    END IF;
  END LOOP;
END $$;

-- Future tables created by the migration role must not silently
-- re-grant public access.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
