/**
 * Backup management (migration 0029) — retention, schedule, file
 * validation, and the Postgres round-trip that proves the hosting-
 * migration scenario: create data → backup → wipe/mutate → restore
 * from the downloaded bytes → data matches, junk is gone, and the
 * pre-restore snapshot is recorded. Corrupt files are rejected
 * before the database is touched.
 *
 * The round-trip suite requires DATABASE_URL to a LOCAL test
 * Postgres (CI provides one); it skips cleanly without it, same
 * pattern as the other Drizzle suites. Unit suites always run.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  DATABASE_URL,
  SUPER_ACTOR,
  setupTestDb,
} from "./customer-order-helpers.ts";
import {
  createBackup,
  deleteBackup,
  downloadBackup,
  isBackupScheduleDue,
  listBackups,
  loadBackupSettings,
  nextBackupRunAt,
  restoreFromBytes,
  saveBackupSettings,
  selectBackupsToDelete,
  validateBackupSettingsInput,
  DEFAULT_BACKUP_SETTINGS,
  type BackupRecord,
} from "../src/modules/backups/service.ts";
import { dumpDatabase, parseBackupFile } from "../src/modules/backups/dump.ts";
import {
  decryptBackupBytes,
  encryptBackupBytes,
  isEncryptedBackup,
} from "../src/modules/backups/encryption.ts";

function record(
  overrides: Partial<BackupRecord> & { id: string; created_at: string }
): BackupRecord {
  return {
    status: "completed",
    trigger: "manual",
    created_by: null,
    object_key: `backups/${overrides.id}.ndjson`,
    size_bytes: 100,
    checksum_sha256: "x",
    table_count: 1,
    row_count: 1,
    schema_version: null,
    encrypted: false,
    file_count: 0,
    error: null,
    started_at: overrides.created_at,
    completed_at: overrides.created_at,
    ...overrides,
  };
}

describe("backup retention policy", () => {
  const now = new Date("2026-12-08T00:00:00Z");
  const backups = [
    record({ id: "newest", created_at: "2026-12-08T00:00:00Z" }),
    record({ id: "second", created_at: "2026-12-07T00:00:00Z" }),
    record({ id: "third", created_at: "2026-12-06T00:00:00Z" }),
    record({ id: "fourth", created_at: "2026-12-05T00:00:00Z" }),
    record({
      id: "running-old",
      status: "running",
      created_at: "2026-11-01T00:00:00Z",
    }),
    record({
      id: "failed-old",
      status: "failed",
      created_at: "2026-11-01T00:00:00Z",
    }),
  ];

  it("keep-N deletes older completed backups beyond the cap", () => {
    const toDelete = selectBackupsToDelete(
      backups,
      { retention_max_count: 2, retention_max_age_days: null },
      now
    );
    assert.deepEqual(toDelete.sort(), ["fourth", "third"]);
  });

  it("never deletes the newest successful backup, even at cap 1 with age cap", () => {
    const toDelete = selectBackupsToDelete(
      backups,
      { retention_max_count: 1, retention_max_age_days: 0 },
      now
    );
    assert.ok(!toDelete.includes("newest"));
    assert.ok(!toDelete.includes("running-old"));
  });

  it("age cap deletes old completed and failed, never running", () => {
    const toDelete = selectBackupsToDelete(
      backups,
      { retention_max_count: 100, retention_max_age_days: 2 },
      now
    );
    assert.ok(toDelete.includes("fourth"));
    assert.ok(toDelete.includes("failed-old"));
    assert.ok(!toDelete.includes("running-old"));
    assert.ok(!toDelete.includes("newest"));
  });
});

describe("backup schedule (Asia/Dhaka)", () => {
  const settings = {
    enabled: true,
    schedule_mode: "daily" as const,
    interval_minutes: 1440,
    frequency: "daily" as const,
    time_of_day: "03:00",
    weekday: 5,
    last_scheduled_run_at: null as string | null,
  };

  it("due after the Dhaka slot, once per slot", () => {
    // 2026-12-08 03:30 Dhaka = 2026-12-07 21:30 UTC.
    const afterSlot = new Date("2026-12-07T21:30:00Z");
    assert.equal(isBackupScheduleDue(settings, afterSlot), true);
    assert.equal(
      isBackupScheduleDue(
        { ...settings, last_scheduled_run_at: "2026-12-07T21:05:00Z" },
        afterSlot
      ),
      false
    );
  });

  it("not due before today's slot when yesterday's already ran", () => {
    // 2026-12-08 02:00 Dhaka = 2026-12-07 20:00 UTC; last run was
    // yesterday's slot (2026-12-06 21:00 UTC).
    const beforeSlot = new Date("2026-12-07T20:00:00Z");
    assert.equal(
      isBackupScheduleDue(
        { ...settings, last_scheduled_run_at: "2026-12-06T21:00:00Z" },
        beforeSlot
      ),
      false
    );
  });

  it("weekly only fires on the configured weekday; disabled never fires", () => {
    const weekly = { ...settings, schedule_mode: "weekly" as const, frequency: "weekly" as const, weekday: 2 };
    // 2026-12-08 is a Tuesday (weekday 2); 04:00 Dhaka = 22:00 UTC Dec 7.
    assert.equal(
      isBackupScheduleDue(weekly, new Date("2026-12-07T22:00:00Z")),
      true
    );
    assert.equal(
      isBackupScheduleDue(
        { ...weekly, enabled: false },
        new Date("2026-12-07T22:00:00Z")
      ),
      false
    );
    assert.equal(
      nextBackupRunAt({ ...weekly, enabled: false }, new Date()),
      null
    );
  });

  it("next run is the next Dhaka slot (when yesterday's slot already ran)", () => {
    const next = nextBackupRunAt(
      { ...settings, last_scheduled_run_at: "2026-12-06T21:00:00Z" },
      new Date("2026-12-07T20:00:00Z") // 02:00 Dhaka Dec 8
    );
    assert.equal(next, "2026-12-07T21:00:00.000Z"); // 03:00 Dhaka
  });
});

describe("backup settings validation", () => {
  const current = {
    ...DEFAULT_BACKUP_SETTINGS,
    encryption_password_set: false,
    last_scheduled_run_at: null,
    next_run_at: null,
    updated_at: null,
  };
  it("rejects bad frequency/time/retention", () => {
    assert.throws(() =>
      validateBackupSettingsInput({ schedule_mode: "hourly" }, current)
    );
    assert.throws(
      () => validateBackupSettingsInput({ interval_minutes: 1 }, current),
      /at least 5 minutes/
    );
    assert.throws(() =>
      validateBackupSettingsInput({ time_of_day: "25:00" }, current)
    );
    assert.throws(() =>
      validateBackupSettingsInput({ retention_max_count: 0 }, current)
    );
    assert.throws(() =>
      validateBackupSettingsInput({ weekday: 7 }, current)
    );
  });
  it("empty age means no age limit", () => {
    const next = validateBackupSettingsInput(
      { retention_max_age_days: "" },
      current
    );
    assert.equal(next.retention_max_age_days, null);
  });
});

describe("backup file validation", () => {
  it("rejects non-backup and corrupt files before touching the DB", () => {
    assert.throws(
      () => parseBackupFile(new TextEncoder().encode("hello\nworld\n")),
      /not a StackMate backup/
    );
    const manifest = JSON.stringify({
      type: "manifest",
      format: "stackmate-backup",
      version: 1,
      created_at: new Date().toISOString(),
      schema_version: null,
      migrations: [],
      extensions: [],
      sequences: [],
      tables: [
        {
          name: "customers",
          row_count: 0,
          columns: [
            {
              name: "id",
              udt: "uuid",
              type: "uuid",
              not_null: true,
              default: null,
              identity: false,
            },
          ],
          constraints: [],
          indexes: [],
        },
      ],
    });
    const corrupt =
      manifest +
      "\n" +
      JSON.stringify({
        type: "checksum",
        sha256: "0".repeat(64),
        tables: 1,
        rows: 0,
      }) +
      "\n";
    assert.throws(
      () => parseBackupFile(new TextEncoder().encode(corrupt)),
      /checksum mismatch/
    );
  });
});

describe("backup interval schedule", () => {
  const base = {
    enabled: true,
    schedule_mode: "interval" as const,
    interval_minutes: 10,
    frequency: "daily" as const,
    time_of_day: "03:00",
    weekday: 5,
    last_scheduled_run_at: "2026-12-08T00:00:00Z" as string | null,
  };
  it("every 10 minutes fires exactly at the interval", () => {
    assert.equal(
      isBackupScheduleDue(base, new Date("2026-12-08T00:09:59Z")),
      false
    );
    assert.equal(
      isBackupScheduleDue(base, new Date("2026-12-08T00:10:00Z")),
      true
    );
    assert.equal(
      nextBackupRunAt(base, new Date("2026-12-08T00:04:00Z")),
      "2026-12-08T00:10:00.000Z"
    );
  });
  it("first interval run is due immediately after enabling", () => {
    assert.equal(
      isBackupScheduleDue(
        { ...base, last_scheduled_run_at: null },
        new Date("2026-12-08T00:00:00Z")
      ),
      true
    );
  });
  it("pre-deploy backups have their own retention group", () => {
    const many = [
      record({ id: "sched-new", created_at: "2026-12-08T00:00:00Z" }),
      record({ id: "sched-old", created_at: "2026-12-01T00:00:00Z" }),
      record({
        id: "deploy-1",
        trigger: "pre_deploy",
        created_at: "2026-12-08T01:00:00Z",
      }),
      record({
        id: "deploy-2",
        trigger: "pre_deploy",
        created_at: "2026-12-08T02:00:00Z",
      }),
      record({
        id: "deploy-3",
        trigger: "pre_deploy",
        created_at: "2026-12-08T03:00:00Z",
      }),
    ];
    const toDelete = selectBackupsToDelete(
      many,
      { retention_max_count: 2, retention_max_age_days: null },
      new Date("2026-12-08T04:00:00Z")
    );
    // sched-old kept (main group within cap); oldest pre-deploy deleted.
    assert.deepEqual(toDelete, ["deploy-1"]);
  });
});

describe("backup encryption", () => {
  it("encrypt → decrypt round-trips; wrong password rejected", async () => {
    const plain = new TextEncoder().encode("stackmate backup payload");
    const encrypted = await encryptBackupBytes(plain, "correct horse battery");
    assert.equal(isEncryptedBackup(encrypted), true);
    const decrypted = await decryptBackupBytes(
      encrypted,
      "correct horse battery"
    );
    assert.deepEqual(decrypted, plain);
    await assert.rejects(
      decryptBackupBytes(encrypted, "wrong password"),
      /wrong password/
    );
    await assert.rejects(decryptBackupBytes(encrypted, null), /password/);
    // Plain files pass through untouched.
    assert.deepEqual(await decryptBackupBytes(plain, null), plain);
  });
});

const DB_NAME = "stackmate_test_backups";

describe.skipIf(!DATABASE_URL)("backup round-trip (Postgres)", () => {
  let store: Awaited<ReturnType<typeof setupTestDb>>["store"];
  let adminClient: Awaited<ReturnType<typeof setupTestDb>>["adminClient"];
  let cleanup: () => Promise<void>;
  const customerId = randomUUID();

  beforeAll(async () => {
    const setup = await setupTestDb(DB_NAME);
    store = setup.store;
    adminClient = setup.adminClient;
    cleanup = setup.cleanup;
  }, 120_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it("dump captures sequence state (called + never-called) from real PG", async () => {
    // Regression: pg_sequences has sequencename/last_value and no
    // is_called; the old query failed on real Postgres (deploy run
    // 48074218479) because this suite never ran in CI.
    await adminClient.query(
      `CREATE SEQUENCE IF NOT EXISTS backup_probe_called START 100`
    );
    await adminClient.query(`SELECT setval('backup_probe_called', 100, true)`);
    await adminClient.query(
      `CREATE SEQUENCE IF NOT EXISTS backup_probe_uncalled START 500`
    );
    const chunks: Uint8Array[] = [];
    await dumpDatabase(store.drizzleDb, async (chunk) => {
      chunks.push(chunk);
    });
    const text = new TextDecoder().decode(
      Buffer.concat(chunks.map((c) => Buffer.from(c)))
    );
    const manifest = JSON.parse(text.split("\n")[0]!);
    const byName = new Map(
      (manifest.sequences as Array<{ name: string; last_value: string | null; is_called: boolean }>).map(
        (s) => [s.name, s]
      )
    );
    assert.deepEqual(byName.get("backup_probe_called"), {
      name: "backup_probe_called",
      last_value: "100",
      is_called: true,
    });
    assert.deepEqual(byName.get("backup_probe_uncalled"), {
      name: "backup_probe_uncalled",
      last_value: "500",
      is_called: false,
    });
  }, 120_000);

  it("backup → mutate → restore from downloaded bytes → data matches", async () => {
    const db = store.drizzleDb;
    await adminClient.query(
      `INSERT INTO customers (id, customer_number, name, email, credit_balance_minor)
       VALUES ($1, 'CUS-BACKUP-1', 'Backup Probe', 'probe@example.com', 12345)`,
      [customerId]
    );

    const settings = await loadBackupSettings(db);
    assert.equal(settings.timezone, "Asia/Dhaka");
    const saved = await saveBackupSettings(
      db,
      { retention_max_count: 3, time_of_day: "04:30" },
      SUPER_ACTOR.user.id
    );
    assert.equal(saved.retention_max_count, 3);
    assert.equal(saved.time_of_day, "04:30");

    await store.r2Bucket.put("media/probe.txt", "probe-file-bytes", {
      httpMetadata: { contentType: "text/plain" },
    });
    const backup = await createBackup(db, store.r2Bucket, {
      trigger: "manual",
      createdBy: SUPER_ACTOR.user.id,
    });
    assert.equal(backup.file_count, 1);
    assert.equal(backup.status, "completed");
    assert.ok((backup.size_bytes ?? 0) > 0);
    assert.ok(backup.checksum_sha256);
    assert.ok((backup.table_count ?? 0) > 50);

    const { body, filename } = await downloadBackup(db, store.r2Bucket, backup.id);
    assert.match(filename, /^stackmate-backup-.*\.ndjson$/);
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    const parsed = parseBackupFile(bytes);
    assert.ok(parsed.totalRows > 0);
    // R2 file carried in the archive; secrets never included.
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0]?.key, "media/probe.txt");
    assert.equal(
      new TextDecoder().decode(parsed.files[0]?.bytes),
      "probe-file-bytes"
    );
    assert.ok(
      (parsed.manifest.secrets_excluded ?? []).includes("users.password_hash")
    );
    assert.ok(!new TextDecoder().decode(bytes).includes("test-only-hash"));

    // Mutate: delete the probe, add junk that must not survive restore.
    await adminClient.query(`DELETE FROM customers WHERE id = $1`, [customerId]);
    await adminClient.query(
      `INSERT INTO customers (id, customer_number, name)
       VALUES ($1, 'CUS-JUNK-1', 'Junk After Backup')`,
      [randomUUID()]
    );

    const outcome = await restoreFromBytes(db, store.r2Bucket, bytes, {
      source: "upload",
      actorUserId: SUPER_ACTOR.user.id,
    });
    assert.ok(outcome.tables > 50);
    assert.ok(outcome.pre_restore_backup_id);

    const probe = await adminClient.query(
      `SELECT name, credit_balance_minor::text AS balance FROM customers WHERE id = $1`,
      [customerId]
    );
    assert.equal(probe.rows[0]?.name, "Backup Probe");
    assert.equal(probe.rows[0]?.balance, "12345");
    const junk = await adminClient.query(
      `SELECT count(*)::int AS n FROM customers WHERE customer_number = 'CUS-JUNK-1'`
    );
    assert.equal(junk.rows[0].n, 0);
    assert.equal(outcome.files_restored, 1);
    const restoredFile = await store.r2Bucket.get("media/probe.txt");
    assert.equal(
      await new Response(restoredFile?.body).text(),
      "probe-file-bytes"
    );
    // Sessions invalidated by restore.
    const sessions = await adminClient.query(
      `SELECT count(*)::int AS n FROM sessions`
    );
    assert.equal(sessions.rows[0].n, 0);

    // Pre-restore snapshot is listed (recovery path) after the rewrite.
    const listed = await listBackups(db);
    assert.ok(
      listed.some(
        (b) => b.id === outcome.pre_restore_backup_id && b.trigger === "pre_restore"
      )
    );

    // Corrupt file: rejected, database untouched.
    const corrupt = new Uint8Array(bytes);
    corrupt[corrupt.length - 30] = (corrupt[corrupt.length - 30] ?? 0) ^ 0xff;
    await assert.rejects(
      restoreFromBytes(db, store.r2Bucket, corrupt, {
        source: "upload",
        actorUserId: SUPER_ACTOR.user.id,
      }),
      /checksum|corrupt|truncated/
    );
    const stillThere = await adminClient.query(
      `SELECT count(*)::int AS n FROM customers WHERE id = $1`,
      [customerId]
    );
    assert.equal(stillThere.rows[0].n, 1);

    // Delete removes record + object.
    const deletable = listed.find((b) => b.id === backup.id);
    if (deletable) {
      await deleteBackup(db, store.r2Bucket, backup.id);
      const after = await listBackups(db);
      assert.ok(!after.some((b) => b.id === backup.id));
    }
  }, 120_000);
});
