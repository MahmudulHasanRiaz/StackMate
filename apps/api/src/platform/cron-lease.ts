/**
 * Cron overlap guard (A-05) — DB-row lease, no new service.
 *
 * `handleScheduled` (app.ts, Worker A2 wiring) calls
 * `tryAcquireCronLease` once per job per tick and `releaseCronLease`
 * when the job finishes. A tick whose predecessor still holds a live
 * lease is SKIPPED, so a slow drain/sweep can never overlap itself
 * and send the same reminders twice.
 *
 * Table `scheduled_job_runs` (Worker C migration — definition assumed
 * here; do not invent a different shape):
 *   id uuid PK default gen_random_uuid(), job_key text NOT NULL,
 *   started_at timestamptz NOT NULL default now(),
 *   finished_at timestamptz, status text NOT NULL, summary jsonb,
 *   error text; index (job_key, started_at DESC).
 *
 * Lease semantics: one atomic INSERT ... SELECT ... WHERE NOT EXISTS
 * claims the lease only when no `running` row for the job started
 * within the staleness window. A `running` row older than
 * CRON_LEASE_STALE_MS is presumed crashed/stuck and no longer blocks
 * a new run (a tick should take seconds; 10 minutes is far past any
 * healthy tick). The lease is a plain row, not an advisory lock, so
 * it survives across store instances and Worker isolates.
 *
 * Missing table (42P01): acquire logs LOUDLY and returns null
 * (FAIL-CLOSED — the tick is skipped, never run unguarded).
 * Direct drizzle queries only — the store's full-state load is never
 * involved.
 */
import { sql, type SQL } from "drizzle-orm";

/** Minimal shape of the drizzle DB handle the lease needs. */
export interface CronLeaseDb {
  execute: (query: SQL) => Promise<{
    rows?: unknown[];
    rowCount?: number | null;
  }>;
}

/** A `running` row older than this no longer blocks a new run. */
export const CRON_LEASE_STALE_MS = 10 * 60 * 1000;

/** Job keys used by handleScheduled (one lease per job per tick). */
export const CRON_JOB_OUTBOX_DRAIN = "outbox_drain";
export const CRON_JOB_RENEWAL_SWEEP = "renewal_sweep";
export const CRON_JOB_BACKUP = "backup";
export const CRON_JOB_RETENTION = "retention_prune";

function isMissingTable(error: unknown): boolean {
  return (error as { code?: string })?.code === "42P01";
}

/**
 * Claim the lease for `jobKey` atomically (Round B): stale running
 * rows are flipped to failed, then INSERT ... ON CONFLICT DO
 * NOTHING against the unique partial index (migration 0031) — of
 * two concurrent ticks exactly one wins. Returns the lease row id
 * (release by id), or null when a live lease is held / the table is
 * missing (FAIL-CLOSED: an unguarded duplicate run is worse than a
 * skipped tick; the next tick retries).
 */
export async function acquireCronLease(
  db: CronLeaseDb,
  jobKey: string
): Promise<string | null> {
  try {
    await db.execute(
      sql`UPDATE scheduled_job_runs
             SET status = 'failed', finished_at = NOW(),
                 error = 'stale lease reclaimed'
           WHERE job_key = ${jobKey} AND status = 'running'
             AND started_at <= NOW() - (${CRON_LEASE_STALE_MS} * INTERVAL '1 millisecond')`
    );
    const res = await db.execute(
      sql`INSERT INTO scheduled_job_runs (job_key, status)
          VALUES (${jobKey}, 'running')
          ON CONFLICT (job_key) WHERE status = 'running' DO NOTHING
          RETURNING id`
    );
    const row = (res.rows?.[0] ?? null) as { id?: string } | null;
    return row?.id ?? null;
  } catch (error) {
    if (isMissingTable(error)) {
      console.error(
        `[stackmate-cron] CRON LEASE UNAVAILABLE: scheduled_job_runs table is missing ` +
          `— job '${jobKey}' SKIPPED (fail-closed). Apply the scheduled_job_runs migration.`
      );
      return null;
    }
    throw error;
  }
}

/** Boolean wrapper kept for existing callers/tests. */
export async function tryAcquireCronLease(
  db: CronLeaseDb,
  jobKey: string
): Promise<boolean> {
  return (await acquireCronLease(db, jobKey)) !== null;
}

/**
 * Release the lease BY ID (the row this caller claimed) — never
 * "the latest running row", which could be another tick's lease.
 * Without an id (legacy callers) falls back to latest-running.
 */
export async function releaseCronLease(
  db: CronLeaseDb,
  jobKey: string,
  summary: unknown,
  leaseId?: string | null
): Promise<void> {
  try {
    if (leaseId) {
      await db.execute(
        sql`UPDATE scheduled_job_runs
               SET finished_at = NOW(),
                   status = 'completed',
                   summary = ${JSON.stringify(summary ?? null)}::jsonb
             WHERE id = ${leaseId} AND job_key = ${jobKey} AND status = 'running'`
      );
      return;
    }
    await db.execute(
      sql`UPDATE scheduled_job_runs
             SET finished_at = NOW(),
                 status = 'completed',
                 summary = ${JSON.stringify(summary ?? null)}::jsonb
           WHERE id = (
             SELECT id FROM scheduled_job_runs
              WHERE job_key = ${jobKey} AND status = 'running'
              ORDER BY started_at DESC LIMIT 1
           )`
    );
  } catch (error) {
    if (isMissingTable(error)) {
      console.error(
        `[stackmate-cron] CRON LEASE RELEASE SKIPPED: scheduled_job_runs table is missing ` +
          `— job '${jobKey}' finished without releasing a lease.`
      );
      return;
    }
    throw error;
  }
}

/**
 * Batch lease acquire/release (Hyperdrive quota fix 2026-12-17):
 * the every-minute cron previously paid 3 statements per job
 * (stale-flip + insert + release) x 4 jobs = 12 queries/tick/env
 * even when every job was idle. These claim/release all due jobs
 * in ONE statement each, preserving per-job independence: a job
 * whose lease is held is simply absent from the returned map.
 */
export async function acquireCronLeases(
  db: CronLeaseDb,
  jobKeys: string[]
): Promise<Map<string, string>> {
  const leases = new Map<string, string>();
  if (jobKeys.length === 0) return leases;
  for (const k of jobKeys) {
    if (!/^[a-z_]+$/.test(k)) throw new Error(`invalid cron job key: ${k}`);
  }
  const keyList = sql.join(jobKeys.map((k) => sql`${k}`), sql`, `);
  const values = sql.join(jobKeys.map((k) => sql`(${k})`), sql`, `);
  try {
    const res = await db.execute(sql`
      WITH stale AS (
        UPDATE scheduled_job_runs
           SET status = 'failed', finished_at = NOW(),
               error = 'stale lease reclaimed'
         WHERE job_key IN (${keyList}) AND status = 'running'
           AND started_at <= NOW() - (${CRON_LEASE_STALE_MS} * INTERVAL '1 millisecond')
        RETURNING id
      ), inserted AS (
        INSERT INTO scheduled_job_runs (job_key, status)
        SELECT v.job_key, 'running' FROM (VALUES ${values}) AS v(job_key)
        ON CONFLICT (job_key) WHERE status = 'running' DO NOTHING
        RETURNING id, job_key
      )
      SELECT id, job_key FROM inserted`);
    for (const row of (res.rows ?? []) as Array<{ id?: string; job_key?: string }>) {
      if (row.id && row.job_key) leases.set(row.job_key, row.id);
    }
    return leases;
  } catch (error) {
    if (isMissingTable(error)) {
      console.error(
        `[stackmate-cron] CRON LEASE UNAVAILABLE: scheduled_job_runs table is missing ` +
          `— jobs ${jobKeys.join(",")} SKIPPED (fail-closed). Apply the scheduled_job_runs migration.`
      );
      return leases;
    }
    throw error;
  }
}

export async function releaseCronLeases(
  db: CronLeaseDb,
  leases: Map<string, string>,
  summaries: Map<string, unknown>
): Promise<void> {
  if (leases.size === 0) return;
  const rows = [...leases.entries()].map(([jobKey, id]) =>
    sql`(${id}::uuid, ${jobKey}, ${JSON.stringify(summaries.get(jobKey) ?? null)}::jsonb)`);
  try {
    await db.execute(sql`
      UPDATE scheduled_job_runs r
         SET finished_at = NOW(), status = 'completed', summary = v.summary
        FROM (VALUES ${sql.join(rows, sql`, `)}) AS v(id, job_key, summary)
       WHERE r.id = v.id AND r.job_key = v.job_key AND r.status = 'running'`);
  } catch (error) {
    if (isMissingTable(error)) {
      console.error(
        `[stackmate-cron] CRON LEASE RELEASE SKIPPED: scheduled_job_runs table is missing.`
      );
      return;
    }
    throw error;
  }
}
