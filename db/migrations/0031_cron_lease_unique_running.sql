-- Audit Round B (integrations 1): atomic cron lease.
-- One RUNNING row per job_key, enforced by a unique partial index.
-- The old INSERT ... WHERE NOT EXISTS claim was not atomic under
-- READ COMMITTED: two concurrent ticks could both insert. With
-- this index the claim is INSERT ... ON CONFLICT DO NOTHING and
-- exactly one tick wins. Stale running rows are first flipped to
-- 'failed' by the claim path (platform/cron-lease.ts), so a crashed
-- tick never blocks the job forever.
-- Dedupe first: keep the newest running row per job, fail the rest.
UPDATE "scheduled_job_runs" r
SET "status" = 'failed', "finished_at" = NOW(),
    "error" = 'superseded duplicate running row (migration 0031)'
WHERE r."status" = 'running'
  AND EXISTS (
    SELECT 1 FROM "scheduled_job_runs" newer
    WHERE newer."job_key" = r."job_key"
      AND newer."status" = 'running'
      AND (newer."started_at", newer."id") > (r."started_at", r."id")
  );

CREATE UNIQUE INDEX IF NOT EXISTS "uq_scheduled_job_runs_one_running"
  ON "scheduled_job_runs" ("job_key")
  WHERE "status" = 'running';
