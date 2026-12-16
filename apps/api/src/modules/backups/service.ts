/**
 * Backup management service (migration 0029).
 *
 * - Settings singleton: automatic schedule (daily/weekly, HH:MM
 *   Asia/Dhaka) + retention policy (max count / max age days).
 * - Create: stream a portable NDJSON dump (dump.ts) into the private
 *   R2 bucket under backups/<id>.ndjson, record metadata, then apply
 *   retention (older completed backups beyond policy are deleted
 *   from R2 + DB; the newest successful backup and any running
 *   backup are never deleted).
 * - Restore (stored backup or uploaded file): validate first, take
 *   an automatic pre-restore snapshot, then full clean rewrite in
 *   one transaction (dump.ts). The snapshot record is re-inserted
 *   after the rewrite so the recovery path stays listed/downloadable
 *   even though the backups table itself was restored.
 *
 * All endpoints are gated on backups.manage in the route layer
 * (super_admin + admin only); every action is audit-logged there /
 * here. Backup archives contain the full database — private bucket
 * only, downloads are authorized per request, never public URLs.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { R2BucketBinding } from "../../env.ts";
import { AppError } from "../../shared/errors.ts";
import {
  dumpDatabase,
  parseBackupFile,
  restoreDatabase,
  type BackupDb,
  type DumpFileInput,
} from "./dump.ts";
import {
  decryptBackupBytes,
  encryptBackupBytes,
  isEncryptedBackup,
} from "./encryption.ts";
import {
  decryptSecretAtRest,
  encryptSecretAtRest,
} from "../../platform/crypto/index.ts";

export type { BackupDb };

export interface BackupRecord {
  id: string;
  status: "running" | "completed" | "failed";
  trigger: "manual" | "scheduled" | "pre_restore" | "pre_deploy";
  created_by: string | null;
  object_key: string | null;
  size_bytes: number | null;
  checksum_sha256: string | null;
  table_count: number | null;
  row_count: number | null;
  schema_version: string | null;
  encrypted: boolean;
  file_count: number | null;
  error: string | null;
  started_at: string;
  completed_at: string | null;
  created_at: string;
}

export interface BackupSettings {
  enabled: boolean;
  schedule_mode: "interval" | "daily" | "weekly";
  interval_minutes: number;
  frequency: "daily" | "weekly";
  time_of_day: string;
  weekday: number;
  timezone: "Asia/Dhaka";
  retention_max_count: number;
  retention_max_age_days: number | null;
  encryption_enabled: boolean;
  encryption_password_set: boolean;
  last_scheduled_run_at: string | null;
  next_run_at: string | null;
  updated_at: string | null;
}

export const MIN_BACKUP_INTERVAL_MINUTES = 5;
export const MAX_BACKUP_INTERVAL_MINUTES = 7 * 24 * 60;

export const DEFAULT_BACKUP_SETTINGS: Omit<
  BackupSettings,
  | "next_run_at"
  | "updated_at"
  | "last_scheduled_run_at"
  | "encryption_password_set"
> = {
  enabled: true,
  schedule_mode: "daily",
  interval_minutes: 1440,
  frequency: "daily",
  time_of_day: "03:00",
  weekday: 5,
  timezone: "Asia/Dhaka",
  retention_max_count: 10,
  retention_max_age_days: null,
  encryption_enabled: false,
};

/** Upload cap for restore-from-file (Workers request limits apply too). */
export const MAX_RESTORE_UPLOAD_BYTES = 256 * 1024 * 1024;

async function queryRows<T>(db: BackupDb, query: ReturnType<typeof sql>): Promise<T[]> {
  const res = await db.execute(query);
  return (res.rows ?? []) as T[];
}

/**
 * Idempotent guard so the feature also works on a fresh installation
 * whose migrations have not run yet (hosting-migration restore target).
 * The migration (0029) remains the canonical schema source.
 */
// ensureBackupTables DDL cache (Hyperdrive quota fix): migration
// 0029 creates these tables; re-running 3 DDL statements on every
// settings load (incl. every cron tick) was pure waste. Cache by
// underlying pg client identity — the leased client is reused
// across requests on an isolate, fresh clients re-ensure once.
const backupTablesEnsuredFor = new WeakSet<object>();
export async function ensureBackupTables(db: BackupDb): Promise<void> {
  const clientKey = (db as unknown as { $client?: object }).$client;
  if (clientKey && backupTablesEnsuredFor.has(clientKey)) return;
  await db.execute(
    sql.raw(`CREATE TABLE IF NOT EXISTS "backups" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "status" text NOT NULL, "trigger" text NOT NULL,
      "created_by" uuid, "object_key" text, "size_bytes" bigint,
      "checksum_sha256" text, "table_count" integer, "row_count" bigint,
      "schema_version" text, "encrypted" boolean NOT NULL DEFAULT false,
      "file_count" integer, "error" text,
      "started_at" timestamptz NOT NULL DEFAULT now(),
      "completed_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now())`)
  );
  await db.execute(
    sql.raw(`CREATE TABLE IF NOT EXISTS "backup_settings" (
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
      "updated_at" timestamptz NOT NULL DEFAULT now())`)
  );
  await db.execute(
    sql`INSERT INTO "backup_settings" ("id") VALUES ('default') ON CONFLICT ("id") DO NOTHING`
  );
  if (clientKey) backupTablesEnsuredFor.add(clientKey);
}

/* ------------------------------------------------------------------ */
/* Schedule (Asia/Dhaka = UTC+6, no DST)                               */
/* ------------------------------------------------------------------ */

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

function dhakaParts(now: Date): { weekday: number; minutes: number } {
  const dhaka = new Date(now.getTime() + DHAKA_OFFSET_MS);
  return {
    weekday: dhaka.getUTCDay(),
    minutes: dhaka.getUTCHours() * 60 + dhaka.getUTCMinutes(),
  };
}

function slotMinutes(timeOfDay: string): number {
  const [h = 0, m = 0] = timeOfDay.split(":").map(Number);
  return h * 60 + m;
}

/** Most recent scheduled slot at or before `now` (UTC instant), or null. */
function lastSlotAt(
  settings: Pick<BackupSettings, "frequency" | "time_of_day" | "weekday">,
  now: Date
): Date | null {
  const slot = slotMinutes(settings.time_of_day);
  for (let daysAgo = 0; daysAgo < 8; daysAgo++) {
    const candidateDhaka = new Date(now.getTime() + DHAKA_OFFSET_MS - daysAgo * 86400000);
    if (settings.frequency === "weekly" && candidateDhaka.getUTCDay() !== settings.weekday) {
      continue;
    }
    const slotDhaka = new Date(
      Date.UTC(
        candidateDhaka.getUTCFullYear(),
        candidateDhaka.getUTCMonth(),
        candidateDhaka.getUTCDate(),
        Math.floor(slot / 60),
        slot % 60
      )
    );
    const slotUtc = new Date(slotDhaka.getTime() - DHAKA_OFFSET_MS);
    if (slotUtc.getTime() <= now.getTime()) return slotUtc;
  }
  return null;
}

export function nextBackupRunAt(
  settings: Pick<
    BackupSettings,
    | "enabled"
    | "schedule_mode"
    | "interval_minutes"
    | "frequency"
    | "time_of_day"
    | "weekday"
    | "last_scheduled_run_at"
  >,
  now = new Date()
): string | null {
  if (!settings.enabled) return null;
  if (settings.schedule_mode === "interval") {
    const intervalMs =
      Math.max(MIN_BACKUP_INTERVAL_MINUTES, settings.interval_minutes) * 60000;
    if (!settings.last_scheduled_run_at) return now.toISOString();
    const next = new Date(
      new Date(settings.last_scheduled_run_at).getTime() + intervalMs
    );
    return (next.getTime() <= now.getTime() ? now : next).toISOString();
  }
  // A missed/due slot runs on the next tick — display "now", not
  // the next future slot.
  if (isBackupScheduleDue(settings, now)) return now.toISOString();
  const slot = slotMinutes(settings.time_of_day);
  for (let daysAhead = 0; daysAhead < 8; daysAhead++) {
    const candidateDhaka = new Date(now.getTime() + DHAKA_OFFSET_MS + daysAhead * 86400000);
    if (settings.schedule_mode === "weekly" && candidateDhaka.getUTCDay() !== settings.weekday) {
      continue;
    }
    const slotDhaka = new Date(
      Date.UTC(
        candidateDhaka.getUTCFullYear(),
        candidateDhaka.getUTCMonth(),
        candidateDhaka.getUTCDate(),
        Math.floor(slot / 60),
        slot % 60
      )
    );
    const slotUtc = new Date(slotDhaka.getTime() - DHAKA_OFFSET_MS);
    if (slotUtc.getTime() > now.getTime()) return slotUtc.toISOString();
  }
  return null;
}

/**
 * Due check, evaluated by the every-minute cron:
 *  - interval mode: every N minutes since the last scheduled run
 *    (N >= 5 enforced at settings save; first run is due immediately
 *    after enabling so the schedule proves itself);
 *  - daily/weekly: most recent Asia/Dhaka slot not yet run
 *    (catch-up after downtime, once per slot).
 * Whatever is configured is honoured exactly within the 5-minute floor.
 */
export function isBackupScheduleDue(
  settings: Pick<
    BackupSettings,
    | "enabled"
    | "schedule_mode"
    | "interval_minutes"
    | "frequency"
    | "time_of_day"
    | "weekday"
    | "last_scheduled_run_at"
  >,
  now = new Date()
): boolean {
  if (!settings.enabled) return false;
  if (settings.schedule_mode === "interval") {
    if (!settings.last_scheduled_run_at) return true;
    const intervalMs =
      Math.max(MIN_BACKUP_INTERVAL_MINUTES, settings.interval_minutes) * 60000;
    return (
      now.getTime() - new Date(settings.last_scheduled_run_at).getTime() >=
      intervalMs
    );
  }
  const slot = lastSlotAt(
    {
      frequency: settings.schedule_mode === "weekly" ? "weekly" : "daily",
      time_of_day: settings.time_of_day,
      weekday: settings.weekday,
    },
    now
  );
  if (!slot) return false;
  if (!settings.last_scheduled_run_at) return true;
  return new Date(settings.last_scheduled_run_at).getTime() < slot.getTime();
}

/* ------------------------------------------------------------------ */
/* Retention                                                           */
/* ------------------------------------------------------------------ */

/**
 * Which backups retention deletes. Rules:
 *  - only completed backups count toward max-count; failed records
 *    are deleted only when an age cap is set and exceeded;
 *  - the most recent successful (completed) backup is NEVER deleted;
 *  - running backups are NEVER deleted.
 */
export function selectBackupsToDelete(
  backups: Array<
    Pick<BackupRecord, "id" | "status" | "created_at"> &
      Partial<Pick<BackupRecord, "trigger">>
  >,
  settings: Pick<BackupSettings, "retention_max_count" | "retention_max_age_days">,
  now = new Date()
): string[] {
  const sorted = [...backups].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );
  const completed = sorted.filter((b) => b.status === "completed");
  const newestCompletedId = completed[0]?.id;
  // Pre-deploy backups get their OWN retention group (same cap), so
  // frequent deploys never silently evict scheduled/manual backups.
  // The policy is shown in the UI next to the retention settings.
  const groupOf = (b: (typeof completed)[number]) =>
    b.trigger === "pre_deploy" ? "pre_deploy" : "main";
  const groupIndex = new Map<string, number>();
  const ageCutoff =
    settings.retention_max_age_days === null
      ? null
      : now.getTime() - settings.retention_max_age_days * 86400000;
  const toDelete: string[] = [];
  completed.forEach((backup) => {
    const group = groupOf(backup);
    const index = groupIndex.get(group) ?? 0;
    groupIndex.set(group, index + 1);
    if (backup.id === newestCompletedId) return;
    const overCount = index >= Math.max(1, settings.retention_max_count);
    const overAge =
      ageCutoff !== null && new Date(backup.created_at).getTime() < ageCutoff;
    if (overCount || overAge) toDelete.push(backup.id);
  });
  if (ageCutoff !== null) {
    for (const backup of sorted) {
      if (backup.status !== "failed") continue;
      if (new Date(backup.created_at).getTime() < ageCutoff) {
        toDelete.push(backup.id);
      }
    }
  }
  return toDelete;
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

interface SettingsRow {
  enabled: boolean;
  schedule_mode: string;
  interval_minutes: number;
  frequency: string;
  time_of_day: string;
  weekday: number;
  retention_max_count: number;
  retention_max_age_days: number | null;
  encryption_enabled: boolean;
  encryption_password_ciphertext: string | null;
  last_scheduled_run_at: string | Date | null;
  updated_at: string | Date | null;
}

function settingsView(row: SettingsRow | null): BackupSettings {
  const base: BackupSettings = {
    ...DEFAULT_BACKUP_SETTINGS,
    encryption_password_set: false,
    last_scheduled_run_at: null,
    next_run_at: null,
    updated_at: null,
  };
  if (row) {
    base.enabled = row.enabled;
    base.schedule_mode =
      row.schedule_mode === "interval" || row.schedule_mode === "weekly"
        ? row.schedule_mode
        : "daily";
    base.interval_minutes = row.interval_minutes;
    base.encryption_enabled = row.encryption_enabled;
    base.encryption_password_set = Boolean(row.encryption_password_ciphertext);
    base.frequency = base.schedule_mode === "weekly" ? "weekly" : "daily";
    base.time_of_day = row.time_of_day;
    base.weekday = row.weekday;
    base.retention_max_count = row.retention_max_count;
    base.retention_max_age_days = row.retention_max_age_days;
    base.last_scheduled_run_at = row.last_scheduled_run_at
      ? new Date(row.last_scheduled_run_at).toISOString()
      : null;
    base.updated_at = row.updated_at ? new Date(row.updated_at).toISOString() : null;
  }
  base.next_run_at = nextBackupRunAt(base);
  return base;
}

export async function loadBackupSettings(db: BackupDb): Promise<BackupSettings> {
  await ensureBackupTables(db);
  const rows = await queryRows<SettingsRow>(
    db,
    sql`SELECT * FROM "backup_settings" WHERE id = 'default'`
  );
  return settingsView(rows[0] ?? null);
}

export interface BackupSettingsInput {
  enabled?: unknown;
  schedule_mode?: unknown;
  interval_minutes?: unknown;
  frequency?: unknown;
  time_of_day?: unknown;
  weekday?: unknown;
  retention_max_count?: unknown;
  retention_max_age_days?: unknown;
  encryption_enabled?: unknown;
  encryption_password?: unknown;
}

export function validateBackupSettingsInput(
  input: BackupSettingsInput,
  current: BackupSettings
): Omit<
  BackupSettings,
  | "timezone"
  | "last_scheduled_run_at"
  | "next_run_at"
  | "updated_at"
  | "encryption_password_set"
> {
  const enabled =
    input.enabled === undefined ? current.enabled : Boolean(input.enabled);
  const scheduleMode =
    input.schedule_mode === undefined
      ? current.schedule_mode
      : input.schedule_mode;
  if (
    scheduleMode !== "interval" &&
    scheduleMode !== "daily" &&
    scheduleMode !== "weekly"
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      "schedule_mode must be interval, daily, or weekly.",
      422
    );
  }
  const intervalMinutes =
    input.interval_minutes === undefined
      ? current.interval_minutes
      : Number(input.interval_minutes);
  if (
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < MIN_BACKUP_INTERVAL_MINUTES ||
    intervalMinutes > MAX_BACKUP_INTERVAL_MINUTES
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Backup interval must be at least ${MIN_BACKUP_INTERVAL_MINUTES} minutes (so backups don't hammer the database) and at most 7 days.`,
      422
    );
  }
  const frequency = scheduleMode === "weekly" ? "weekly" : "daily";
  const timeOfDay =
    input.time_of_day === undefined ? current.time_of_day : String(input.time_of_day);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) {
    throw new AppError("VALIDATION_ERROR", "time_of_day must be HH:MM (24h).", 422);
  }
  const weekday =
    input.weekday === undefined ? current.weekday : Number(input.weekday);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new AppError("VALIDATION_ERROR", "weekday must be 0 (Sunday) to 6 (Saturday).", 422);
  }
  const retentionMaxCount =
    input.retention_max_count === undefined
      ? current.retention_max_count
      : Number(input.retention_max_count);
  if (
    !Number.isInteger(retentionMaxCount) ||
    retentionMaxCount < 1 ||
    retentionMaxCount > 365
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      "retention_max_count must be between 1 and 365.",
      422
    );
  }
  let retentionMaxAgeDays: number | null;
  if (input.retention_max_age_days === undefined) {
    retentionMaxAgeDays = current.retention_max_age_days;
  } else if (
    input.retention_max_age_days === null ||
    input.retention_max_age_days === ""
  ) {
    retentionMaxAgeDays = null;
  } else {
    retentionMaxAgeDays = Number(input.retention_max_age_days);
    if (
      !Number.isInteger(retentionMaxAgeDays) ||
      retentionMaxAgeDays < 1 ||
      retentionMaxAgeDays > 3650
    ) {
      throw new AppError(
        "VALIDATION_ERROR",
        "retention_max_age_days must be between 1 and 3650, or empty for no age limit.",
        422
      );
    }
  }
  const encryptionEnabled =
    input.encryption_enabled === undefined
      ? current.encryption_enabled
      : Boolean(input.encryption_enabled);
  return {
    enabled,
    schedule_mode: scheduleMode,
    interval_minutes: intervalMinutes,
    frequency,
    time_of_day: timeOfDay,
    weekday,
    retention_max_count: retentionMaxCount,
    retention_max_age_days: retentionMaxAgeDays,
    encryption_enabled: encryptionEnabled,
  };
}

export async function saveBackupSettings(
  db: BackupDb,
  input: BackupSettingsInput,
  updatedBy: string | null,
  encryption?: { key: string; keyVersion: string }
): Promise<BackupSettings> {
  const current = await loadBackupSettings(db);
  const next = validateBackupSettingsInput(input, current);
  const newPassword =
    typeof input.encryption_password === "string" &&
    input.encryption_password.length > 0
      ? input.encryption_password
      : null;
  if (next.encryption_enabled && !newPassword && !current.encryption_password_set) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Set a backup password to enable encryption. If the password is forgotten, encrypted backups cannot be restored.",
      422
    );
  }
  if (newPassword && newPassword.length < 8) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Backup password must be at least 8 characters.",
      422
    );
  }
  let passwordCiphertext: string | null | undefined;
  if (!next.encryption_enabled) {
    passwordCiphertext = null; // disabling clears the stored password
  } else if (newPassword) {
    if (!encryption?.key) {
      throw new AppError(
        "STORE_UNAVAILABLE",
        "Encryption key is not configured; cannot store the backup password.",
        503
      );
    }
    passwordCiphertext = encryptSecretAtRest(
      newPassword,
      encryption.key,
      encryption.keyVersion,
      "backup:encryption-password"
    );
  }
  await db.execute(
    sql`UPDATE "backup_settings" SET
          enabled = ${next.enabled},
          schedule_mode = ${next.schedule_mode},
          interval_minutes = ${next.interval_minutes},
          frequency = ${next.frequency},
          time_of_day = ${next.time_of_day},
          weekday = ${next.weekday},
          retention_max_count = ${next.retention_max_count},
          retention_max_age_days = ${next.retention_max_age_days},
          encryption_enabled = ${next.encryption_enabled},
          encryption_password_ciphertext = ${
            passwordCiphertext === undefined
              ? sql`encryption_password_ciphertext`
              : passwordCiphertext
          },
          updated_by = ${updatedBy}::uuid,
          updated_at = now()
        WHERE id = 'default'`
  );
  return loadBackupSettings(db);
}

/** Decrypt the configured backup password, or null when encryption is off. */
export async function loadBackupEncryptionPassword(
  db: BackupDb,
  encryption?: { key: string }
): Promise<string | null> {
  await ensureBackupTables(db);
  const rows = await queryRows<{
    encryption_enabled: boolean;
    encryption_password_ciphertext: string | null;
  }>(
    db,
    sql`SELECT encryption_enabled, encryption_password_ciphertext
        FROM "backup_settings" WHERE id = 'default'`
  );
  const row = rows[0];
  if (!row?.encryption_enabled || !row.encryption_password_ciphertext) {
    return null;
  }
  if (!encryption?.key) {
    throw new AppError(
      "STORE_UNAVAILABLE",
      "Backup encryption is enabled but the encryption key is not configured.",
      503
    );
  }
  return decryptSecretAtRest(
    row.encryption_password_ciphertext,
    encryption.key,
    "backup:encryption-password"
  );
}

/* ------------------------------------------------------------------ */
/* Backup records                                                      */
/* ------------------------------------------------------------------ */

interface BackupRow {
  id: string;
  status: string;
  trigger: string;
  created_by: string | null;
  object_key: string | null;
  size_bytes: string | number | null;
  checksum_sha256: string | null;
  table_count: number | null;
  row_count: string | number | null;
  schema_version: string | null;
  encrypted: boolean;
  file_count: number | null;
  error: string | null;
  started_at: string | Date;
  completed_at: string | Date | null;
  created_at: string | Date;
}

function backupView(row: BackupRow): BackupRecord {
  return {
    id: row.id,
    status: row.status as BackupRecord["status"],
    trigger: row.trigger as BackupRecord["trigger"],
    created_by: row.created_by,
    object_key: row.object_key,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    checksum_sha256: row.checksum_sha256,
    table_count: row.table_count,
    row_count: row.row_count === null ? null : Number(row.row_count),
    schema_version: row.schema_version,
    encrypted: Boolean(row.encrypted),
    file_count: row.file_count,
    error: row.error,
    started_at: new Date(row.started_at).toISOString(),
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
  };
}

export async function listBackups(db: BackupDb): Promise<BackupRecord[]> {
  await ensureBackupTables(db);
  const rows = await queryRows<BackupRow>(
    db,
    sql`SELECT * FROM "backups" ORDER BY created_at DESC LIMIT 200`
  );
  return rows.map(backupView);
}

export async function getBackup(db: BackupDb, id: string): Promise<BackupRecord> {
  await ensureBackupTables(db);
  const rows = await queryRows<BackupRow>(
    db,
    sql`SELECT * FROM "backups" WHERE id = ${id}::uuid`
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", "Backup not found.", 404);
  return backupView(rows[0]);
}

async function insertBackupRecord(
  db: BackupDb,
  record: BackupRecord
): Promise<void> {
  await db.execute(
    sql`INSERT INTO "backups"
          (id, status, trigger, created_by, object_key, size_bytes,
           checksum_sha256, table_count, row_count, schema_version,
           encrypted, file_count, error, started_at, completed_at, created_at)
        VALUES (${record.id}::uuid, ${record.status}, ${record.trigger},
                ${record.created_by}::uuid, ${record.object_key},
                ${record.size_bytes}, ${record.checksum_sha256},
                ${record.table_count}, ${record.row_count},
                ${record.schema_version}, ${record.encrypted},
                ${record.file_count}, ${record.error},
                ${record.started_at}::timestamptz,
                ${record.completed_at}::timestamptz,
                ${record.created_at}::timestamptz)
        ON CONFLICT (id) DO NOTHING`
  );
}

export async function applyRetention(
  db: BackupDb,
  bucket: R2BucketBinding,
  settings?: BackupSettings
): Promise<string[]> {
  const effective = settings ?? (await loadBackupSettings(db));
  const backups = await listBackups(db);
  const toDelete = selectBackupsToDelete(backups, effective);
  for (const id of toDelete) {
    const backup = backups.find((b) => b.id === id);
    if (backup?.object_key) {
      await bucket.delete(backup.object_key).catch(() => {});
    }
    await db.execute(sql`DELETE FROM "backups" WHERE id = ${id}::uuid`);
  }
  return toDelete;
}

/** List every R2 object that belongs in a backup (all but backups/). */
export async function listBackupFiles(
  bucket: R2BucketBinding
): Promise<DumpFileInput[]> {
  const files: DumpFileInput[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list(cursor ? { limit: 1000, cursor } : { limit: 1000 });
    for (const object of page.objects) {
      if (object.key.startsWith("backups/")) continue;
      const body = await bucket.get(object.key);
      if (!body?.body) continue;
      files.push({
        key: object.key,
        contentType: object.httpMetadata?.contentType ?? null,
        body: body.body,
      });
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
  return files;
}

/**
 * Create one backup: record (running) → stream dump (DB + R2 files,
 * secrets redacted) to R2, optionally password-encrypted → record
 * (completed/failed) → retention. Throws on failure after recording
 * it, so callers surface a real error.
 */
export async function createBackup(
  db: BackupDb,
  bucket: R2BucketBinding,
  options: {
    trigger: BackupRecord["trigger"];
    createdBy: string | null;
    applyRetentionAfter?: boolean;
    /** Plaintext backup password when encryption is on, else null. */
    encryptionPassword?: string | null;
    /** Include R2 files (default true). */
    includeFiles?: boolean;
  }
): Promise<BackupRecord> {
  await ensureBackupTables(db);
  const id = randomUUID();
  const encrypted = Boolean(options.encryptionPassword);
  const objectKey = `backups/${id}.ndjson${encrypted ? ".enc" : ""}`;
  const startedAt = new Date().toISOString();
  await db.execute(
    sql`INSERT INTO "backups" (id, status, trigger, created_by, object_key, encrypted, started_at, created_at)
        VALUES (${id}::uuid, 'running', ${options.trigger},
                ${options.createdBy}::uuid, ${objectKey}, ${encrypted},
                ${startedAt}::timestamptz, ${startedAt}::timestamptz)`
  );
  try {
    const files =
      options.includeFiles === false ? [] : await listBackupFiles(bucket);
    let result;
    if (encrypted) {
      // AES-GCM is one-shot: collect the dump, encrypt, then put.
      const chunks: Uint8Array[] = [];
      result = await dumpDatabase(
        db,
        async (chunk) => {
          chunks.push(chunk);
        },
        files
      );
      const plaintext = new Uint8Array(result.sizeBytes);
      let offset = 0;
      for (const chunk of chunks) {
        plaintext.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const ciphertext = await encryptBackupBytes(
        plaintext,
        options.encryptionPassword!
      );
      await bucket.put(objectKey, ciphertext, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: { backup_id: id, trigger: options.trigger, encrypted: "1" },
      });
      result = { ...result, sizeBytes: ciphertext.byteLength };
    } else {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const putPromise = bucket.put(objectKey, readable, {
        httpMetadata: { contentType: "application/x-ndjson" },
        customMetadata: { backup_id: id, trigger: options.trigger },
      });
      putPromise.catch(() => {});
      try {
        result = await dumpDatabase(
          db,
          async (chunk) => {
            await writer.write(chunk);
          },
          files
        );
        await writer.close();
      } catch (err) {
        await writer.abort(err).catch(() => {});
        throw err;
      }
      await putPromise;
    }
    await db.execute(
      sql`UPDATE "backups" SET status = 'completed',
            size_bytes = ${result.sizeBytes},
            checksum_sha256 = ${result.checksumSha256},
            table_count = ${result.tableCount},
            row_count = ${result.rowCount},
            schema_version = ${result.schemaVersion},
            file_count = ${result.fileCount},
            completed_at = now()
          WHERE id = ${id}::uuid`
    );
    const record = await getBackup(db, id);
    if (options.applyRetentionAfter !== false) {
      await applyRetention(db, bucket).catch((err) => {
        console.error(
          "[stackmate-backup] retention failed",
          err instanceof Error ? err.message : "unknown error"
        );
      });
    }
    return record;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Backup failed.";
    await db
      .execute(
        sql`UPDATE "backups" SET status = 'failed', error = ${message},
              completed_at = now() WHERE id = ${id}::uuid`
      )
      .catch(() => {});
    await bucket.delete(objectKey).catch(() => {});
    throw err instanceof AppError
      ? err
      : new AppError("BACKUP_FAILED", `Backup failed: ${message}`, 500);
  }
}

export async function deleteBackup(
  db: BackupDb,
  bucket: R2BucketBinding,
  id: string
): Promise<{ deleted: true; id: string }> {
  const backup = await getBackup(db, id);
  if (backup.status === "running") {
    throw new AppError("CONFLICT", "A running backup cannot be deleted.", 409);
  }
  if (backup.object_key) await bucket.delete(backup.object_key);
  await db.execute(sql`DELETE FROM "backups" WHERE id = ${id}::uuid`);
  return { deleted: true, id };
}

export async function downloadBackup(
  db: BackupDb,
  bucket: R2BucketBinding,
  id: string
): Promise<{ body: ReadableStream<Uint8Array>; filename: string; size: number }> {
  const backup = await getBackup(db, id);
  if (backup.status !== "completed" || !backup.object_key) {
    throw new AppError("CONFLICT", "Only a completed backup can be downloaded.", 409);
  }
  const object = await bucket.get(backup.object_key);
  if (!object?.body) {
    throw new AppError("NOT_FOUND", "Backup file is missing from storage.", 404);
  }
  const stamp = backup.created_at.replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  return {
    body: object.body,
    filename: `stackmate-backup-${stamp}.ndjson${backup.encrypted ? ".enc" : ""}`,
    size: object.size,
  };
}

/* ------------------------------------------------------------------ */
/* Restore                                                             */
/* ------------------------------------------------------------------ */

export interface RestoreOutcome {
  restored_at: string;
  tables: number;
  rows: number;
  files_restored: number;
  schema_version: string | null;
  /** Set when the backup predates the current schema (auto-migrated). */
  migrated_from_schema: string | null;
  pre_restore_backup_id: string;
  source: "upload" | "stored";
}

/**
 * Restore from backup bytes (uploaded file or stored R2 object —
 * same engine). Decrypts + validates BEFORE touching the DB,
 * rejects newer-schema backups, snapshots the current DB first,
 * then clean-rewrites DB + R2 files. Sessions are invalidated
 * (dumped empty + truncated), so everyone signs in again.
 */
export async function restoreFromBytes(
  db: BackupDb,
  bucket: R2BucketBinding,
  bytes: Uint8Array,
  options: {
    source: "upload" | "stored";
    actorUserId: string | null;
    password?: string | null;
    encryption?: { key: string };
  }
): Promise<RestoreOutcome> {
  if (bytes.byteLength === 0) {
    throw new AppError("VALIDATION_ERROR", "Backup file is empty.", 422);
  }
  if (bytes.byteLength > MAX_RESTORE_UPLOAD_BYTES) {
    throw new AppError("PAYLOAD_TOO_LARGE", "Backup file exceeds the restore size limit.", 413);
  }
  const plaintext = await decryptBackupBytes(bytes, options.password);
  const parsed = parseBackupFile(plaintext); // throws before any DB write

  // Schema-version rules: a backup from a NEWER schema than this
  // installation is rejected; an older-schema backup auto-migrates
  // (newer columns take their defaults, newer tables start empty).
  await ensureBackupTables(db);
  const targetMigrations = await queryRows<{ tag: string }>(
    db,
    sql`SELECT tag FROM "__stackmate_migrations" ORDER BY id ASC`
  ).catch(() => [] as Array<{ tag: string }>);
  const targetTags = new Set(targetMigrations.map((r) => r.tag));
  const manifestMigrations = parsed.manifest.migrations ?? [];
  const unknownMigrations = manifestMigrations.filter(
    (tag) => !targetTags.has(tag)
  );
  // M8: numeric schema-version comparison as a second guard — a
  // manifest whose migrations list was trimmed must not bypass the
  // newer-schema rejection via schema_version alone. A fresh target
  // (no applied migrations) may restore any backup: the manifest DDL
  // recreates the schema, then migrations run forward.
  const versionIdx = (tag: string | null | undefined): number => {
    const m = /^(\d+)_/.exec(tag ?? "");
    return m ? Number.parseInt(m[1]!, 10) : -1;
  };
  const manifestIdx = Math.max(
    versionIdx(parsed.manifest.schema_version),
    ...manifestMigrations.map(versionIdx)
  );
  const targetIdx = Math.max(-1, ...targetMigrations.map((r) => versionIdx(r.tag)));
  if (
    targetTags.size > 0 &&
    (unknownMigrations.length > 0 || manifestIdx > targetIdx)
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      `This backup was made by a newer StackMate schema (${parsed.manifest.schema_version ?? "unknown"}) than this installation. Upgrade this installation first, then restore. Database untouched.`,
      422
    );
  }
  const migratedFromSchema =
    parsed.manifest.schema_version &&
    targetMigrations.length > 0 &&
    parsed.manifest.schema_version !==
      targetMigrations[targetMigrations.length - 1]?.tag
      ? parsed.manifest.schema_version
      : null;

  const snapshotPassword = await loadBackupEncryptionPassword(
    db,
    options.encryption
  ).catch(() => null);
  const snapshot = await createBackup(db, bucket, {
    trigger: "pre_restore",
    createdBy: options.actorUserId,
    applyRetentionAfter: false,
    encryptionPassword: snapshotPassword,
  });

  let result;
  try {
    result = await restoreDatabase(db, parsed);
  } catch (err) {
    throw err instanceof AppError
      ? err
      : new AppError(
          "RESTORE_FAILED",
          `Restore failed and was rolled back. The pre-restore snapshot (${snapshot.id}) is your recovery path. ${
            err instanceof Error ? err.message : ""
          }`,
          500
        );
  }

  // Invalidate every session explicitly (backups dump sessions empty,
  // but an older-format file must not resurrect live sessions).
  await db
    .execute(sql.raw(`TRUNCATE TABLE "sessions" CASCADE`))
    .catch(() => {});

  // R2 files: clean rewrite — remove current non-backup objects,
  // then write the backup's files back.
  let filesRestored = 0;
  try {
    let cursor: string | undefined;
    for (;;) {
      const page = await bucket.list(cursor ? { limit: 1000, cursor } : { limit: 1000 });
      for (const object of page.objects) {
        if (!object.key.startsWith("backups/")) {
          await bucket.delete(object.key);
        }
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    for (const file of parsed.files) {
      await bucket.put(
        file.key,
        file.bytes,
        file.contentType
          ? { httpMetadata: { contentType: file.contentType } }
          : undefined
      );
      filesRestored++;
    }
  } catch (err) {
    throw new AppError(
      "RESTORE_FAILED",
      `Database restored, but restoring files failed partway (${filesRestored}/${parsed.files.length} files). The pre-restore snapshot (${snapshot.id}) is your recovery path. ${
        err instanceof Error ? err.message : ""
      }`,
      500
    );
  }

  // The rewrite restored the source backups table, wiping the
  // snapshot's record. Re-insert it so the recovery path stays
  // listed and downloadable in the restored installation.
  await ensureBackupTables(db).catch(() => {});
  await insertBackupRecord(db, snapshot).catch(() => {});

  // The source dump captured its own backup row mid-run
  // (status='running'); no backup is running after a restore, so
  // normalize stale running rows or the restored backup could
  // never be deleted/restored again.
  await db
    .execute(
      sql.raw(
        `UPDATE "backups" SET status = 'completed',
                completed_at = COALESCE(completed_at, now())
          WHERE status = 'running' AND object_key IS NOT NULL`
      )
    )
    .catch(() => {});
  await db
    .execute(
      sql.raw(
        `UPDATE "backups" SET status = 'failed',
                error = COALESCE(error, 'Interrupted before restore.'),
                completed_at = COALESCE(completed_at, now())
          WHERE status = 'running'`
      )
    )
    .catch(() => {});

  return {
    restored_at: new Date().toISOString(),
    tables: result.tables,
    rows: result.rows,
    files_restored: filesRestored,
    schema_version: result.schemaVersion,
    migrated_from_schema: migratedFromSchema,
    pre_restore_backup_id: snapshot.id,
    source: options.source,
  };
}

export async function restoreFromStoredBackup(
  db: BackupDb,
  bucket: R2BucketBinding,
  id: string,
  actorUserId: string | null,
  options?: { password?: string | null; encryption?: { key: string } }
): Promise<RestoreOutcome> {
  const backup = await getBackup(db, id);
  if (backup.status !== "completed" || !backup.object_key) {
    throw new AppError("CONFLICT", "Only a completed backup can be restored.", 409);
  }
  const object = await bucket.get(backup.object_key);
  if (!object) {
    throw new AppError("NOT_FOUND", "Backup file is missing from storage.", 404);
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  return restoreFromBytes(db, bucket, bytes, {
    source: "stored",
    actorUserId,
    password: options?.password ?? null,
    ...(options?.encryption ? { encryption: options.encryption } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* Scheduled run (called from the every-minute cron)                   */
/* ------------------------------------------------------------------ */

export async function runScheduledBackupIfDue(
  db: BackupDb,
  bucket: R2BucketBinding,
  now = new Date(),
  encryption?: { key: string }
): Promise<{ ran: boolean; backup_id?: string; error?: string }> {
  const settings = await loadBackupSettings(db);
  if (!isBackupScheduleDue(settings, now)) return { ran: false };
  // Stamp only on SUCCESS (Round B): a failed scheduled backup is
  // retried on the next cron tick instead of waiting for the next
  // slot. The cron lease prevents overlap; the failed record stays
  // visible either way.
  try {
    const backup = await createBackup(db, bucket, {
      trigger: "scheduled",
      createdBy: null,
      encryptionPassword: await loadBackupEncryptionPassword(db, encryption),
    });
    await db.execute(
      sql`UPDATE "backup_settings"
          SET last_scheduled_run_at = ${now.toISOString()}::timestamptz
          WHERE id = 'default'`
    );
    return { ran: true, backup_id: backup.id };
  } catch (err) {
    return {
      ran: true,
      error: err instanceof Error ? err.message : "Scheduled backup failed.",
    };
  }
}
