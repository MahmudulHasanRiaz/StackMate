/**
 * Scheduled (cron) jobs — extracted from apps/api/src/app.ts
 * `handleScheduled` (Hono migration wiring step).
 *
 * The Worker `scheduled` handler is NOT an HTTP request, so it does not
 * go through the Hono app. This module owns the two cron jobs
 * (transactional outbox drain + renewal/expiry sweep with reminder
 * mail) as a plain function of `(store, env)` — the caller
 * (`createStackMateApp` in app.ts) resolves env + the request-scoped
 * store and closes the store in `finally`, exactly like the old
 * `handleScheduled` did. No behaviour is changed here, only the form:
 * the jobs moved out so app.ts can become composition-only (~200
 * lines) without losing the cron path.
 *
 * Jobs (in order — the sweep never blocks the drain):
 * 1. Outbox drain (`processTransactionalOutboxBatch`) with the real
 *    webhook transport (C-2: without it the dispatcher records
 *    "simulated", never "delivered") and the real Meta CAPI deliverer
 *    (E-01: `createCapiDeliver(env)` — without it CAPI events stay
 *    simulated; with it they are really delivered to Meta, and an
 *    event with no Meta destination is terminal "skipped", C-2
 *    Option A).
 * 2. Renewal + expiry sweep (`runRenewalExpirySweep`, ADR-0009) with
 *    reminder mail via SMTP (B-15: SMTP settings loaded ONCE per tick).
 *
 * A-05 guard (cron lease, platform/cron-lease.ts): one lease per job
 * per tick — outbox_drain + renewal_sweep are independent jobs, so a
 * stuck drain never blocks the sweep and vice versa. A job whose lease
 * is still held by a previous tick is SKIPPED (logged), never run
 * twice. Each lease releases with a run summary in the inner finally,
 * BEFORE the caller closes the store's pg client (the release itself
 * needs the DB). No drizzleDb (in-memory/test store) → no lease, the
 * tick runs unguarded as today.
 */
import type { StackMateBindings } from "./env.ts";
import { StackMateDataStore } from "./platform/db/store.ts";
import {
  CRON_JOB_BACKUP,
  CRON_JOB_OUTBOX_DRAIN,
  CRON_JOB_RENEWAL_SWEEP,
  CRON_JOB_RETENTION,
  acquireCronLeases,
  releaseCronLeases,
} from "./platform/cron-lease.ts";
import {
  runScheduledBackupIfDue,
  type BackupDb,
} from "./modules/backups/service.ts";
import {
  createCapiDeliver,
  createRealWebhookTransport,
  processTransactionalOutboxBatch,
} from "./modules/webhooks/service.ts";
import {
  markSweepRemindersSent,
  runRenewalExpirySweep,
} from "./modules/renewal/sweep.ts";
import {
  loadSmtpSettings,
  type ResolvedSmtpSettings,
} from "./modules/auth-config/service.ts";
import { type sendStackMateEmail } from "./modules/email/service.ts";
import { sendEmailViaSmtp } from "./shared/http.ts";


/**
 * Cron self-throttle (Hyperdrive quota, 2026-12-22): deployed Worker
 * triggers are NOT reconciled by the build-once release (versions
 * upload never touches triggers), and a Workers Builds git deploy can
 * reset them — so the deployed schedule can silently be every-minute
 * while wrangler.jsonc says 5-min (prod) / hourly (staging). Observed
 * staging burn 4.37k/day ≈ every-minute tick x ~3 statements vs the
 * 264/day hourly model. Gate in code, before any store/DB work, so
 * trigger drift can never burn quota again: staging runs only at
 * minute 0, every other env only at minute % 5 === 0. No cron
 * expression (tests/manual invocation) always runs.
 */
export function cronTickAllowed(
  appEnv: string | undefined,
  event?: { cron?: string; scheduledTime?: number }
): boolean {
  if (!event?.cron) return true;
  const minute = new Date(event.scheduledTime ?? Date.now()).getUTCMinutes();
  return appEnv === "staging" ? minute === 0 : minute % 5 === 0;
}

export interface ScheduledJobResult {
  claimed: number;
  delivered: number;
  // C-2/D-6: the dispatcher also counts simulated deliveries.
  simulated: number;
  // Q3: events with no subscribed active endpoint.
  skipped: number;
  retrying: number;
  dead_lettered: number;
}

/**
 * Run one cron tick: outbox drain, then renewal/expiry sweep with
 * reminder mail. Never throws for a job failure — a failed sweep or
 * reminder send is logged and retried on the next tick, and the drain
 * result is always returned (a skipped drain answers with the zeroed
 * report shape, never a different object). The caller owns the store
 * lifecycle (resolve before, close after).
 */
export async function runScheduledJobs(
  store: StackMateDataStore,
  env: StackMateBindings,
  event?: { cron?: string; scheduledTime?: number }
): Promise<ScheduledJobResult> {
  // Idle budget (2026-12-17 incident: every-minute cron x2 envs
  // burned ~89k idle queries/day). Prod ticks every 5 min (outbox
  // latency <=5 min), staging hourly. Backup-schedule check every
  // 15 min (default 03:00 slot aligns; custom HH:MM may run up to
  // 14 min late), renewal sweep + retention hourly (date-level
  // work). Model + CI budget: scripts/resource-budget.mjs. No cron
  // expression (tests/manual) runs everything, as before.
  const tickMinute = event?.scheduledTime
    ? new Date(event.scheduledTime).getUTCMinutes()
    : new Date().getUTCMinutes();
  const gated = Boolean(event?.cron);
  const dueJobs: string[] = [CRON_JOB_OUTBOX_DRAIN];
  if (!gated || tickMinute === 0) dueJobs.push(CRON_JOB_RENEWAL_SWEEP);
  if (!gated || tickMinute % 15 === 0) dueJobs.push(CRON_JOB_BACKUP);
  if (!gated || tickMinute === 0) dueJobs.push(CRON_JOB_RETENTION);
  const leaseDb = (store as unknown as { drizzleDb?: unknown }).drizzleDb as
    | Parameters<typeof acquireCronLeases>[0]
    | undefined;
  // Batch leases: ONE acquire + ONE release statement for all due
  // jobs (was 3 statements per job). summaries collected per job.
  let leases = new Map<string, string>();
  const summaries = new Map<string, unknown>();
  if (leaseDb) {
    try {
      leases = await acquireCronLeases(leaseDb, dueJobs);
    } catch (err) {
      console.error(
        `[stackmate-cron] lease acquire failed — skipping tick (fail-closed)`,
        err instanceof Error ? err.message : "unknown error"
      );
      leases = new Map();
    }
  }
  const leaseFor = (jobKey: string): string | null =>
    !leaseDb ? "unguarded" : (leases.get(jobKey) ?? null);
  const releaseAllLeases = async (): Promise<void> => {
    if (!leaseDb || leases.size === 0) return;
    await releaseCronLeases(leaseDb, leases, summaries).catch((err) => {
      console.error(
        `[stackmate-cron] failed to release leases`,
        err instanceof Error ? err.message : "unknown error"
      );
    });
  };

  // The await is LOAD-BEARING (cron bug 2026-11-16): `return
  // <pending promise>` runs the caller's finally block BEFORE the
  // promise settles, so without it the store close ends the store's pg
  // client while the drain is still running and the drain's first
  // BEGIN throws "Client was closed and is not queryable" — every
  // cron invocation errored (~1/min uncaught exceptions in the
  // Cloudflare metrics) and the outbox never drained on schedule.
  // C-2: the cron passes the real transport — without it the
  // dispatcher runs simulated and records "simulated" (never
  // "delivered"). E-01: it also passes the real Meta CAPI deliverer
  // (`createCapiDeliver`) — without it CAPI events stay simulated;
  // with it they are really delivered to Meta (delivered only on
  // HTTP 2xx + events_received >= 1), and an event with no Meta
  // destination is terminal "skipped" (C-2 Option A).
  let drainResult: Awaited<ReturnType<typeof processTransactionalOutboxBatch>> | null =
    null;
  const drainLease = leaseFor(CRON_JOB_OUTBOX_DRAIN);
  if (drainLease !== null) {
    try {
      drainResult = await processTransactionalOutboxBatch(store, {
        encryptionKey: env.ENCRYPTION_KEY_V1,
        allowHttpLocal: env.APP_ENV === "local" || env.APP_ENV === "test",
        transport: createRealWebhookTransport({
          allowHttpLocal: env.APP_ENV === "local" || env.APP_ENV === "test",
        }),
        capiDeliver: createCapiDeliver(env),
      });
    } finally {
      summaries.set(CRON_JOB_OUTBOX_DRAIN, drainResult ?? { skipped: false });
    }
  } else {
    console.log(
      "[stackmate-cron] outbox drain skipped: previous tick still holds the lease"
    );
  }

  // Renewal + expiry sweep (ADR-0009): runs AFTER the drain, so a
  // sweep failure can never block outbox delivery. The sweep itself
  // never throws (its report carries per-item errors); the reminder
  // sends below are best-effort and a failed send is NOT marked
  // sent, so the next minute's run retries it (send-first-then-mark).
  const sweepLease = dueJobs.includes(CRON_JOB_RENEWAL_SWEEP) ? leaseFor(CRON_JOB_RENEWAL_SWEEP) : null;
  if (sweepLease !== null) {
    let sweepSummary: Record<string, unknown> = { skipped: false };
    try {
      const sweep = await runRenewalExpirySweep(store, {
        licenseVerifierSecret: env.LICENSE_VERIFIER_SECRET,
        encryptionSecret: env.ENCRYPTION_KEY_V1,
        requestId: `cron:sweep:${new Date().toISOString()}`,
        timeZone: env.DEFAULT_TIMEZONE,
      });
      // B-15: load SMTP settings ONCE per tick (decrypt included)
      // and reuse for every reminder send, instead of one load +
      // decrypt per reminder. When SMTP is not configured the loop
      // is skipped outright — no per-reminder load at all. The
      // preloaded settings are threaded through sendEmailViaSmtp
      // (Worker B's optional param on sendStackMateEmail — not
      // landed yet, so the per-send load inside it still runs;
      // the tick-level gate + plumbing are in place).
      const smtpDb = (store as unknown as { drizzleDb?: unknown })
        .drizzleDb as Parameters<typeof sendStackMateEmail>[0] | undefined;
      let preloadedSmtp: ResolvedSmtpSettings | null = null;
      if (smtpDb && sweep.reminders_due.length > 0) {
        preloadedSmtp = await loadSmtpSettings(smtpDb, {
          encryptionKey: env.ENCRYPTION_KEY_V1,
          keyVersion: env.ACTIVE_ENCRYPTION_KEY_VERSION,
        }).catch(() => null);
      }
      const smtpReady =
        preloadedSmtp !== null &&
        preloadedSmtp.enabled &&
        Boolean(preloadedSmtp.host) &&
        Boolean(preloadedSmtp.from_address);
      const sent: typeof sweep.reminders_due = [];
      if (sweep.reminders_due.length > 0 && !smtpReady) {
        console.log(
          "[stackmate-cron] SMTP not configured — skipping",
          sweep.reminders_due.length,
          "reminder(s) this tick"
        );
      }
      for (const reminder of sweep.reminders_due) {
        if (!smtpReady) break;
        const result = await sendEmailViaSmtp(
          store,
          env,
          {
            to: reminder.to_email,
            subject: reminder.subject,
            text: reminder.text,
          },
          preloadedSmtp
        );
        if (result.sent) sent.push(reminder);
      }
      if (sent.length > 0) await markSweepRemindersSent(store, sent);
      sweepSummary = {
        reminders_due: sweep.reminders_due.length,
        reminders_sent: sent.length,
      };
    } catch (err) {
      // Never fail the cron (and never mask the drain result) for
      // sweep or reminder-mail errors — the next run retries.
      // F-10: log the message only, never the raw error object.
      console.error(
        "[stackmate-cron] renewal sweep failed",
        err instanceof Error ? err.message : "unknown error"
      );
      sweepSummary = {
        sweep_error: err instanceof Error ? err.message : "unknown error",
      };
    } finally {
      summaries.set(CRON_JOB_RENEWAL_SWEEP, sweepSummary);
    }
  } else {
    console.log(
      "[stackmate-cron] renewal sweep skipped: previous tick still holds the lease"
    );
  }

  // Automatic database backup (migration 0029): the every-minute
  // cron checks the admin-configured schedule (daily/weekly, HH:MM
  // Asia/Dhaka) and runs at most one backup per slot. Independent
  // lease, never blocks the drain/sweep, never throws into the tick.
  const backupLease = dueJobs.includes(CRON_JOB_BACKUP) ? leaseFor(CRON_JOB_BACKUP) : null;
  if (backupLease !== null) {
    let backupSummary: Record<string, unknown> = { skipped: false };
    try {
      const backupDb = (store as unknown as { drizzleDb?: unknown })
        .drizzleDb as BackupDb | undefined;
      if (!backupDb) {
        backupSummary = { skipped: true, reason: "no database" };
      } else if (
        !env.R2_BUCKET &&
        (env.APP_ENV === "staging" || env.APP_ENV === "production")
      ) {
        // Fail closed: never write a backup to an in-memory bucket.
        console.error(
          "[stackmate-cron] scheduled backup skipped: R2 bucket not configured"
        );
        backupSummary = { skipped: true, reason: "R2 bucket not configured" };
      } else {
        const result = await runScheduledBackupIfDue(
          backupDb,
          env.R2_BUCKET ?? store.r2Bucket,
          new Date(),
          { key: env.ENCRYPTION_KEY_V1 }
        );
        backupSummary = { ...result };
        if (result.ran) {
          console.log(
            "[stackmate-cron] scheduled backup",
            result.backup_id ?? result.error ?? "done"
          );
        }
      }
    } catch (err) {
      console.error(
        "[stackmate-cron] scheduled backup failed",
        err instanceof Error ? err.message : "unknown error"
      );
      backupSummary = {
        backup_error: err instanceof Error ? err.message : "unknown error",
      };
    } finally {
      summaries.set(CRON_JOB_BACKUP, backupSummary);
    }
  }

  // Round C H4 retention pruning: config-gated (RETENTION_*_DAYS,
  // default off), terminal rows only, bounded batches. Also runs the
  // expiry cleanup (sessions/nonces/idempotency/rate-limit) which
  // previously had no cron caller. Independent lease, never throws.
  const retentionLease = dueJobs.includes(CRON_JOB_RETENTION) ? leaseFor(CRON_JOB_RETENTION) : null;
  if (retentionLease !== null) {
    let retentionSummary: Record<string, unknown> = { skipped: false };
    try {
      const storeWithPrune = store as unknown as {
        pruneRetentionRows?: (c: Record<string, number>) => Promise<Record<string, number>>;
        cleanupExpiredRows?: () => Promise<Record<string, number>>;
      };
      const days = (v: string | undefined): number => {
        const n = Number(v ?? 0);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      };
      const pruned = storeWithPrune.pruneRetentionRows
        ? await storeWithPrune.pruneRetentionRows({
            trackingDays: days(env.RETENTION_TRACKING_DAYS),
            webhookDays: days(env.RETENTION_WEBHOOK_DAYS),
            outboxDays: days(env.RETENTION_OUTBOX_DAYS),
            licenseEventsDays: days(env.RETENTION_LICENSE_EVENTS_DAYS),
          })
        : {};
      const expired = storeWithPrune.cleanupExpiredRows
        ? await storeWithPrune.cleanupExpiredRows()
        : {};
      retentionSummary = { pruned, expired };
    } catch (err) {
      console.error(
        "[stackmate-cron] retention pruning failed",
        err instanceof Error ? err.message : "unknown error"
      );
      retentionSummary = {
        retention_error: err instanceof Error ? err.message : "unknown error",
      };
    } finally {
      summaries.set(CRON_JOB_RETENTION, retentionSummary);
    }
  }

  await releaseAllLeases();

  // The scheduled return type is the drain report — a skipped drain
  // answers with the zeroed report shape, never a different object.
  return (
    drainResult ?? {
      claimed: 0,
      delivered: 0,
      simulated: 0,
      skipped: 0,
      retrying: 0,
      dead_lettered: 0,
    }
  );
}
