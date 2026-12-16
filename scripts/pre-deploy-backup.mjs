#!/usr/bin/env node
/**
 * Pre-deploy automatic backup (Boss decision 2026-12-08).
 *
 * Runs in the deploy workflows BEFORE migrations: dumps the database
 * (same portable NDJSON format as Settings → Backups, secrets
 * redacted), uploads it to the private R2 bucket under backups/,
 * records it in the `backups` table with trigger `pre_deploy` so it
 * appears in Settings → Backups like any other backup (deletable),
 * and applies retention to the pre-deploy group (same max-count cap,
 * separate group so deploys never evict scheduled backups).
 *
 * Failure BLOCKS the deploy (exit 1): deploying without the safety
 * snapshot is exactly what this step exists to prevent.
 *
 * Env:
 *   DATABASE_MIGRATION_URL / DATABASE_URL  session-mode DB connection
 *                           (required; Supabase direct :5432 or
 *                           session pooler *.pooler.supabase.com:5432)
 *   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID  for wrangler R2 upload
 *   BACKUP_R2_BUCKET        default stackmate-private-assets
 *   BACKUP_ENCRYPTION_PASSWORD  optional; when set the pre-deploy
 *                           backup file is password-encrypted
 * Note: R2 *files* are not included in the pre-deploy snapshot (DB +
 * settings only — migrations are the risk being covered); scheduled/
 * manual backups from the admin include R2 files.
 */
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { checkMigrationUrl } from "./migration-url-guard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const connectionString =
  process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;
const guardError = checkMigrationUrl(connectionString, {
  label: "DATABASE_MIGRATION_URL/DATABASE_URL (pre-deploy backup)",
  expectedRef: process.env.EXPECTED_SUPABASE_REF,
});
if (guardError) {
  console.error(guardError);
  process.exit(1);
}
const bucket = process.env.BACKUP_R2_BUCKET || "stackmate-private-assets";
const password = process.env.BACKUP_ENCRYPTION_PASSWORD || null;

const requireFromApi = createRequire(join(root, "apps", "api", "package.json"));
const pg = requireFromApi("pg");
const { drizzle } = requireFromApi("drizzle-orm/node-postgres");
const { sql } = requireFromApi("drizzle-orm");
const { dumpDatabase } = await import(
  pathToFileURL(join(root, "apps/api/src/modules/backups/dump.ts")).href
);
const { encryptBackupBytes } = await import(
  pathToFileURL(join(root, "apps/api/src/modules/backups/encryption.ts")).href
);

const client = new (pg.default ?? pg).Client({ connectionString });
await client.connect();
const db = drizzle(client);

const id = randomUUID();
const encrypted = Boolean(password);
const objectKey = `backups/${id}.ndjson${encrypted ? ".enc" : ""}`;
const tmpFile = join(tmpdir(), `stackmate-pre-deploy-${id}.ndjson`);

try {
  // Same idempotent guard as the service (fresh DB before migration 0029).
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
    sql`INSERT INTO "backups" (id, status, trigger, object_key, encrypted)
        VALUES (${id}::uuid, 'running', 'pre_deploy', ${objectKey}, ${encrypted})`
  );

  const chunks = [];
  const result = await dumpDatabase(
    db,
    async (chunk) => {
      chunks.push(chunk);
    },
    []
  );
  let bytes = new Uint8Array(result.sizeBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (encrypted) bytes = await encryptBackupBytes(bytes, password);
  await writeFile(tmpFile, bytes);

  const upload = spawnSync(
    "pnpm",
    [
      "--filter",
      "@stackmate/api",
      "exec",
      "wrangler",
      "r2",
      "object",
      "put",
      `${bucket}/${objectKey}`,
      "--file",
      tmpFile,
      "--remote",
    ],
    { stdio: "inherit", cwd: root, shell: false }
  );
  if (upload.status !== 0) {
    throw new Error(
      "R2 upload of the pre-deploy backup failed (wrangler r2 object put). " +
        "Check CLOUDFLARE_API_TOKEN has R2 edit permission for the bucket."
    );
  }

  await db.execute(
    sql`UPDATE "backups" SET status = 'completed',
          size_bytes = ${bytes.byteLength},
          checksum_sha256 = ${result.checksumSha256},
          table_count = ${result.tableCount},
          row_count = ${result.rowCount},
          schema_version = ${result.schemaVersion},
          file_count = 0,
          completed_at = now()
        WHERE id = ${id}::uuid`
  );
  console.log(
    `Pre-deploy backup completed: ${objectKey} (${bytes.byteLength} bytes, ${result.tableCount} tables, ${result.rowCount} rows${encrypted ? ", encrypted" : ""}).`
  );

  // Retention for the pre-deploy group (same cap as settings, default 10).
  const settingsRows = await db.execute(
    sql`SELECT retention_max_count FROM "backup_settings" WHERE id = 'default'`
  ).catch(() => ({ rows: [] }));
  const cap = Math.max(
    1,
    Number(settingsRows.rows?.[0]?.retention_max_count ?? 10)
  );
  const old = await db.execute(
    sql`SELECT id, object_key FROM "backups"
        WHERE trigger = 'pre_deploy' AND status = 'completed'
        ORDER BY created_at DESC OFFSET ${cap}`
  );
  for (const row of old.rows ?? []) {
    if (row.object_key) {
      spawnSync(
        "pnpm",
        [
          "--filter",
          "@stackmate/api",
          "exec",
          "wrangler",
          "r2",
          "object",
          "delete",
          `${bucket}/${row.object_key}`,
          "--remote",
        ],
        { stdio: "inherit", cwd: root, shell: false }
      );
    }
    await db.execute(sql`DELETE FROM "backups" WHERE id = ${row.id}::uuid`);
    console.log(`Retention deleted old pre-deploy backup ${row.id}.`);
  }
} catch (err) {
  const message = err instanceof Error ? err.message : "unknown error";
  await db
    .execute(
      sql`UPDATE "backups" SET status = 'failed', error = ${message},
            completed_at = now() WHERE id = ${id}::uuid`
    )
    .catch(() => {});
  console.error(`ERROR: pre-deploy backup failed: ${message}`);
  console.error("Deploy blocked: fix the backup step before deploying.");
  process.exitCode = 1;
} finally {
  await unlink(tmpFile).catch(() => {});
  await client.end().catch(() => {});
}
