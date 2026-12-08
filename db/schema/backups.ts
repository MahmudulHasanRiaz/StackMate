import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Database backups (backup feature, migration 0029).
 *
 * One row per backup run. The backup archive itself lives in the
 * private R2 bucket under `backups/<id>.ndjson` — only metadata lives
 * here. A backup is a self-contained, portable NDJSON file (manifest
 * + schema DDL + every public table's rows + SHA-256 checksum line)
 * so it can be downloaded and later uploaded into a FRESH
 * installation (hosting migration) and fully restored: the target
 * database is wiped and rewritten from the file.
 *
 * `trigger` vocabulary: manual | scheduled | pre_restore (the
 * automatic snapshot taken immediately before any restore, so a bad
 * restore is reversible). `status`: running | completed | failed.
 *
 * Deliberately NOT part of the DrizzleStore full-state load (same as
 * scheduled_job_runs): backup history is read with direct drizzleDb
 * queries only.
 */
export const backups = pgTable(
  "backups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    status: text("status").notNull(), // running | completed | failed
    trigger: text("trigger").notNull(), // manual | scheduled | pre_restore | pre_deploy
    // Staff user id for manual/pre-restore runs; null for scheduled.
    // No FK: backup history must survive staff record removal.
    createdBy: uuid("created_by"),
    objectKey: text("object_key"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    checksumSha256: text("checksum_sha256"),
    tableCount: integer("table_count"),
    rowCount: bigint("row_count", { mode: "number" }),
    schemaVersion: text("schema_version"),
    encrypted: boolean("encrypted").notNull().default(false),
    fileCount: integer("file_count"),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_backups_created_at").on(table.createdAt.desc())]
);

/**
 * Backup schedule + retention settings (migration 0029).
 *
 * SINGLETON row (id `default`), edited from Settings → Backups:
 *  - enabled/frequency/time_of_day/weekday: automatic backup schedule
 *    in Asia/Dhaka (the every-minute cron checks due-ness).
 *  - retention_max_count: keep at most this many completed backups;
 *    older ones are deleted (R2 object + row) after each successful
 *    backup. The most recent successful backup is NEVER deleted.
 *  - retention_max_age_days: optional age cap (null = no age cap).
 *  - last_scheduled_run_at: last automatic run start, so a schedule
 *    fires once per slot even though the cron ticks every minute.
 */
export const backupSettings = pgTable("backup_settings", {
  id: text("id").primaryKey(), // always "default"
  enabled: boolean("enabled").notNull().default(true),
  // interval: every interval_minutes (min 5) | daily: time_of_day |
  // weekly: weekday + time_of_day. All Asia/Dhaka.
  scheduleMode: text("schedule_mode").notNull().default("daily"),
  intervalMinutes: integer("interval_minutes").notNull().default(1440),
  frequency: text("frequency").notNull().default("daily"), // legacy mirror of schedule_mode daily/weekly
  timeOfDay: text("time_of_day").notNull().default("03:00"), // HH:MM, Asia/Dhaka
  weekday: integer("weekday").notNull().default(5), // 0=Sunday..6=Saturday (weekly)
  retentionMaxCount: integer("retention_max_count").notNull().default(10),
  retentionMaxAgeDays: integer("retention_max_age_days"),
  // Optional backup-file password encryption (default off). The
  // password itself is stored encrypted at rest (ENCRYPTION_KEY_V1)
  // and never returned by the API; forgotten password = unrestorable.
  encryptionEnabled: boolean("encryption_enabled").notNull().default(false),
  encryptionPasswordCiphertext: text("encryption_password_ciphertext"),
  lastScheduledRunAt: timestamp("last_scheduled_run_at", {
    withTimezone: true,
  }),
  updatedBy: uuid("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
