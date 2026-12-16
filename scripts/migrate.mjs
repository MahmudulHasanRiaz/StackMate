/**
 * Controlled PostgreSQL migration runner implementing ADR-0002:
 * - Acquires a PostgreSQL transaction/session advisory lock (pg_try_advisory_lock) so concurrent deploys cannot race.
 * - Tracks applied migrations with SHA-256 checksums in `__stackmate_migrations`.
 * - Fails closed if a previously applied migration file was modified (checksum mismatch) or if SQL execution fails.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { checkMigrationUrl } from "./migration-url-guard.mjs";
import { withLockRetry } from "./migration-retry.mjs";

const isDryRun = process.argv.includes("--dry-run");
const connectionString = process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL;

const root = process.cwd();
const migrationsDir = join(root, "db", "migrations");
const journalPath = join(migrationsDir, "meta", "_journal.json");

const journal = JSON.parse(await readFile(journalPath, "utf8"));
const migrations = [];

// Append-only enforcement (Audit Round C M9): journal must be a
// strictly increasing, duplicate-free append log. A migration may
// only ever be ADDED at the end — never inserted, reordered, or
// renumbered (applied-checksum + DB-ahead checks below enforce the
// same rule against the live database).
{
  const seen = new Set();
  let prevIdx = -1;
  let prevWhen = -1;
  for (const entry of journal.entries) {
    if (typeof entry.idx !== "number" || entry.idx <= prevIdx) {
      console.error(`ERROR: migration journal idx must strictly increase (bad entry: ${entry.tag}). Migrations are append-only.`);
      process.exit(1);
    }
    if (typeof entry.when === "number" && entry.when <= prevWhen) {
      console.error(`ERROR: migration journal when must strictly increase (bad entry: ${entry.tag}). Migrations are append-only.`);
      process.exit(1);
    }
    if (seen.has(entry.tag)) {
      console.error(`ERROR: duplicate migration journal tag: ${entry.tag}`);
      process.exit(1);
    }
    seen.add(entry.tag);
    prevIdx = entry.idx;
    if (typeof entry.when === "number") prevWhen = entry.when;
  }
}

for (const entry of journal.entries) {
  const filePath = join(migrationsDir, `${entry.tag}.sql`);
  const sql = await readFile(filePath, "utf8");
  const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
  migrations.push({ idx: entry.idx, tag: entry.tag, sql, checksum });
}

if (isDryRun) {
  console.log(`[dry-run] Validated ${migrations.length} ordered SQL migrations:`);
  for (const m of migrations) {
    console.log(`  - [${m.idx}] ${m.tag}.sql (sha256: ${m.checksum.slice(0, 16)}...)`);
  }
  process.exit(0);
}

if (!connectionString) {
  console.error("ERROR: DATABASE_MIGRATION_URL or DATABASE_URL is required to apply migrations.");
  process.exit(1);
}

// Neon was dropped by the owner on 2026-12-08 (limits too small);
// the database is Supabase (later possibly another/self-hosted
// Postgres). Refuse Neon, the transaction pooler (6543) and
// Hyperdrive so a stale secret can never silently migrate the
// wrong database. Supabase direct (db.<ref>.supabase.co:5432) and
// session pooler (*.pooler.supabase.com:5432, IPv4 for CI) are
// both accepted. The connection string itself is never printed.
const guardError = checkMigrationUrl(connectionString, { expectedRef: process.env.EXPECTED_SUPABASE_REF });
if (guardError) {
  console.error(guardError);
  process.exit(1);
}

// NOTE: bare `import("pg")` does NOT resolve from the repo root under pnpm
// (pnpm isolates dependencies per workspace package). Resolve pg through
// the API package, which declares it as a dependency.
const requireFromApi = createRequire(join(root, "apps", "api", "package.json"));
let pgModule = null;
try {
  pgModule = requireFromApi("pg");
} catch {
  pgModule = null;
}
if (!pgModule) {
  console.error("ERROR: 'pg' driver is not installed. Run 'pnpm install' before running live database migrations.");
  process.exit(1);
}

const { Client } = pgModule.default ?? pgModule;
const client = new Client({ connectionString });
const ADVISORY_LOCK_ID = "849201746291045";

// Lock/statement timeouts (M9): a migration must never wait forever
// on a lock or run unbounded. Defaults are generous (index builds on
// hot tables); operators may override via env for a known-large DB.
const lockTimeoutMs = Number(process.env.MIGRATION_LOCK_TIMEOUT_MS ?? 30_000);
const statementTimeoutMs = Number(process.env.MIGRATION_STATEMENT_TIMEOUT_MS ?? 600_000);
const lockAttempts = Number(process.env.MIGRATION_LOCK_ATTEMPTS ?? 15);
if (!Number.isInteger(lockAttempts) || lockAttempts < 1 || lockAttempts > 60) {
  console.error("ERROR: MIGRATION_LOCK_ATTEMPTS must be an integer between 1 and 60.");
  process.exit(1);
}
for (const [name, value] of [["MIGRATION_LOCK_TIMEOUT_MS", lockTimeoutMs], ["MIGRATION_STATEMENT_TIMEOUT_MS", statementTimeoutMs]]) {
  if (!Number.isInteger(value) || value < 1000) {
    console.error(`ERROR: ${name} must be an integer >= 1000 (milliseconds).`);
    process.exit(1);
  }
}

let connected = false;
try {
  await client.connect();
  connected = true;
  // Pin schema + log target identity (refs/names only, no secret):
  // journal + app tables live in public; an inherited search_path
  // must never split journal from tables.
  await client.query(`SET search_path TO public, pg_temp`);
  const identity = await client.query(
    `SELECT current_database() AS db, current_user AS usr,
            current_setting('search_path') AS sp,
            (SELECT count(*)::int FROM information_schema.tables
              WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS public_tables,
            to_regclass('public.users') IS NOT NULL AS has_users`
  );
  const idr = identity.rows[0];
  console.log(
    `Migration target: database=${idr.db} user=${idr.usr} search_path=${idr.sp} public_tables=${idr.public_tables} public.users=${idr.has_users ? "present" : "absent"}`
  );
  await client.query(`SET lock_timeout = ${lockTimeoutMs}`);
  await client.query(`SET statement_timeout = ${statementTimeoutMs}`);
  const lockRes = await client.query(`SELECT pg_try_advisory_lock(${ADVISORY_LOCK_ID}) AS acquired`);
  if (!lockRes.rows[0]?.acquired) {
    throw new Error("Could not acquire PostgreSQL migration advisory lock; another migration is in progress.");
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS public."__stackmate_migrations" (
      "id" serial PRIMARY KEY,
      "tag" varchar(160) NOT NULL UNIQUE,
      "checksum" varchar(64) NOT NULL,
      "applied_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  const appliedRes = await client.query(`SELECT "tag", "checksum" FROM public."__stackmate_migrations" ORDER BY "id" ASC`);
  const appliedMap = new Map(appliedRes.rows.map((r) => [r.tag, r.checksum]));

  // Append-only vs the live DB (M9): an applied tag missing from the
  // journal means the database is AHEAD of this code (or a migration
  // was deleted) — fail closed instead of silently ignoring it. A
  // pending migration whose idx is below the highest applied idx was
  // inserted into history — also fail closed.
  const journalTags = new Set(migrations.map((m) => m.tag));
  const unknownApplied = [...appliedMap.keys()].filter((tag) => !journalTags.has(tag));
  if (unknownApplied.length > 0) {
    throw new Error(
      `CRITICAL: database has applied migration(s) not in this journal: ${unknownApplied.join(", ")}. ` +
      `The database is ahead of this code or a migration file was deleted. Refusing to migrate.`
    );
  }
  const maxAppliedIdx = Math.max(
    -1,
    ...migrations.filter((m) => appliedMap.has(m.tag)).map((m) => m.idx)
  );
  const insertedIntoHistory = migrations.filter(
    (m) => !appliedMap.has(m.tag) && m.idx < maxAppliedIdx
  );
  if (insertedIntoHistory.length > 0) {
    throw new Error(
      `CRITICAL: pending migration(s) ${insertedIntoHistory.map((m) => m.tag).join(", ")} sit below already-applied idx ${maxAppliedIdx}. ` +
      `Migrations are append-only; add new work as a new migration at the end.`
    );
  }

  for (const m of migrations) {
    const existingChecksum = appliedMap.get(m.tag);
    if (existingChecksum) {
      if (existingChecksum !== m.checksum) {
        throw new Error(
          `CRITICAL: Applied migration '${m.tag}' checksum mismatch (expected ${existingChecksum}, found ${m.checksum}). Never edit an already-applied migration.`
        );
      }
      console.log(`Skipping already-applied migration: ${m.tag}`);
      continue;
    }

    console.log(`Applying migration: ${m.tag}...`);
    // Per-attempt lock wait is capped short: a queued ACCESS
    // EXCLUSIVE DDL request blocks new app reads behind it, so one
    // long wait would stall the live app. On 55P03 we roll back
    // (leaving the lock queue) and retry with backoff until the DDL
    // lands between app transactions. See migration-retry.mjs.
    const attemptLockTimeoutMs = Math.min(lockTimeoutMs, 5_000);
    await withLockRetry(
      async () => {
        await client.query("BEGIN");
        await client.query(`SET LOCAL lock_timeout = ${attemptLockTimeoutMs}`);
        await client.query(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
        try {
          await client.query(m.sql);
          await client.query(
            `INSERT INTO public."__stackmate_migrations" ("tag", "checksum") VALUES ($1, $2)`,
            [m.tag, m.checksum]
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        }
      },
      {
        attempts: lockAttempts,
        onRetry: async ({ attempt, attempts, delayMs }) => {
          console.log(
            `Migration ${m.tag}: lock timeout (55P03) on attempt ${attempt}/${attempts}; retrying in ${delayMs}ms.`
          );
          // Diagnostics only (no query text, no session killing):
          // who is sitting idle-in-transaction holding table locks?
          try {
            const blockers = await client.query(
              `SELECT pid, state, wait_event_type,
                      EXTRACT(EPOCH FROM (now() - xact_start))::int AS xact_age_s
                 FROM pg_stat_activity
                WHERE datname = current_database()
                  AND pid <> pg_backend_pid()
                  AND state = 'idle in transaction'
                  AND xact_start < now() - interval '10 seconds'
                ORDER BY xact_start ASC LIMIT 5`
            );
            for (const row of blockers.rows) {
              console.log(
                `  possible blocker: pid=${row.pid} state=${row.state} xact_age=${row.xact_age_s}s`
              );
            }
          } catch {
            // Diagnostics must never fail the migration.
          }
        },
      }
    );
    console.log(`Successfully applied migration: ${m.tag}`);
  }

  // Post-migrate proof on THIS connection: journal complete and
  // core app table present in public. Catches wrong-DB/schema
  // splits that "already applied" alone cannot.
  const post = await client.query(
    `SELECT (SELECT count(*)::int FROM public."__stackmate_migrations") AS journal,
            (SELECT count(*)::int FROM information_schema.tables
              WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS public_tables,
            to_regclass('public.users') IS NOT NULL AS has_users`
  );
  const pr = post.rows[0];
  console.log(
    `Post-migrate check: journal=${pr.journal}/${migrations.length} public_tables=${pr.public_tables} public.users=${pr.has_users ? "present" : "MISSING"}`
  );
  if (pr.journal !== migrations.length || !pr.has_users || pr.public_tables < 10) {
    throw new Error(
      "Post-migrate check failed: journal incomplete or public.users missing on the migration target. " +
      "The migration URL and the Worker/Hyperdrive database may not be the same project."
    );
  }
  console.log("All pending database migrations applied successfully.");
} finally {
  if (connected) {
    await client.query(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_ID})`).catch(() => {});
  }
  await client.end().catch(() => {});
}
