/**
 * Portable database backup dump + restore engine (migration 0029).
 *
 * FORMAT — one downloadable NDJSON file, self-contained:
 *   line 1   manifest: { type:"manifest", format:"stackmate-backup",
 *            version:1, created_at, schema_version (latest migration
 *            tag), migrations:[applied tags], extensions:[...],
 *            sequences:[{name,last_value,is_called}],
 *            tables:[{ name, row_count, columns:[{name,udt,type,
 *            not_null,default,identity}], constraints:[{name,kind,
 *            definition}], indexes:[{name,definition}] }] }
 *   then     data lines: { type:"rows", table, rows:[[text|null,...]] }
 *            — every value is the column's ::text form (null stays
 *            null), batched 500 rows/line, so restore can cast each
 *            parameter back with $n::<udt> and preserve IDs, bigint,
 *            jsonb, arrays, timestamps exactly.
 *   last     { type:"checksum", sha256, tables, rows } — SHA-256 of
 *            every byte before this line. Restore validates the
 *            checksum, format, and manifest BEFORE touching the DB;
 *            a corrupt/incompatible file is rejected untouched.
 *
 * SNAPSHOT (Round C H1): the whole dump runs inside ONE
 * REPEATABLE READ, READ ONLY transaction, so schema, counts and
 * rows are one consistent snapshot even while the app writes.
 * Rows are keyset-paginated on the primary key (never ctid/OFFSET,
 * which can skip/duplicate under concurrent updates); tables with
 * no single-column PK fall back to a single ordered scan inside
 * the same snapshot. Manifest row_count is validated against the
 * rows actually emitted (dump) and actually present (parse).
 *
 * RESTORE — full clean rewrite, one transaction:
 *   BEGIN → create missing extensions/sequences/tables from the
 *   manifest DDL (fresh-install case) → TRUNCATE every table in the
 *   backup CASCADE → insert all rows (FK triggers disabled via
 *   session_replication_role=replica when the DB role allows it;
 *   otherwise parent-first topological order) → reset sequences →
 *   COMMIT. Any failure rolls the whole transaction back, so the
 *   database is never left half-old/half-new. The caller takes an
 *   automatic pre-restore snapshot first (service.ts), which is the
 *   recovery path if a restore ever needs undoing.
 */
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { AppError } from "../../shared/errors.ts";

export interface BackupDb {
  execute: (query: SQL) => Promise<{
    rows?: unknown[];
    rowCount?: number | null;
  }>;
}

export const BACKUP_FORMAT = "stackmate-backup";
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_BATCH_ROWS = 500;
const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

export interface BackupColumn {
  name: string;
  udt: string;
  type: string;
  not_null: boolean;
  default: string | null;
  identity: boolean;
}
export interface BackupConstraint {
  name: string;
  kind: string; // p | u | f | c
  definition: string;
}
export interface BackupTableSchema {
  name: string;
  row_count: number;
  columns: BackupColumn[];
  constraints: BackupConstraint[];
  indexes: Array<{ name: string; definition: string }>;
}
export interface BackupFileEntry {
  key: string;
  content_type: string | null;
}

export interface BackupTrigger {
  name: string;
  table: string;
  definition: string;
}

export interface BackupManifest {
  type: "manifest";
  format: string;
  version: number;
  created_at: string;
  schema_version: string | null;
  migrations: string[];
  extensions: string[];
  sequences: Array<{ name: string; last_value: string | null; is_called: boolean }>;
  tables: BackupTableSchema[];
  /** R2 objects (media/evidence/branding) carried in the archive. */
  files?: BackupFileEntry[];
  /** Secret columns redacted from this backup (never included). */
  secrets_excluded?: string[];
  /** Tables dumped empty (sessions/tokens — restore invalidates them). */
  emptied_tables?: string[];
  /** User triggers (immutability guards) — recreated on restore. */
  triggers?: BackupTrigger[];
}

/**
 * Secrets are NEVER in a backup (Boss decision 2026-12-08). Any
 * column that looks like a secret/password/token-hash/ciphertext is
 * redacted (null, or a unique placeholder when NOT NULL); the
 * manifest lists every redacted column and the UI shows the
 * re-entry checklist for migration. Staff passwords and 2FA must be
 * reset after a restore; OAuth/SMTP/webhook/site/signing secrets
 * must be re-entered.
 */
const SECRET_COLUMN_RE =
  /(^|_)(secret|password|private_key|private_jwk|access_token|refresh_token|id_token)(_|$)|token_hash|ciphertext|backup_codes|(^|_)encrypted_/i;

/**
 * Jsonb secret scan: recursively redact values whose KEY looks like
 * a secret (same regex as columns) inside a jsonb text value, so a
 * secret nested in payload/configuration/changes never rides along.
 * Non-JSON text passes through unchanged (it is not jsonb-shaped).
 */
export function redactJsonbSecrets(text: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return text; }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = isSecretColumn("", k) ? null : walk(val);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(parsed));
}
const SECRET_COLUMN_ALLOW_RE = /version|type|prefix|expires|policy|enabled/i;
export function isSecretColumn(table: string, column: string): boolean {
  if (table === "backup_settings" && column === "encryption_password_ciphertext") return true;
  if (SECRET_COLUMN_ALLOW_RE.test(column)) return false;
  return SECRET_COLUMN_RE.test(column);
}

/** Dumped empty: restore invalidates all sessions and live tokens. */
export const EMPTIED_TABLES = new Set([
  "sessions",
  "verifications",
  "password_reset_tokens",
  "rate_limit_buckets",
]);

function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name)) {
    throw new AppError("VALIDATION_ERROR", `Unsafe identifier in backup: ${name}`, 422);
  }
  return `"${name}"`;
}

async function queryRows<T>(db: BackupDb, query: SQL): Promise<T[]> {
  const res = await db.execute(query);
  return (res.rows ?? []) as T[];
}

/** Latest applied migration tag + all applied tags, if tracked. */
async function loadMigrationInfo(
  db: BackupDb
): Promise<{ schemaVersion: string | null; migrations: string[] }> {
  try {
    // to_regclass first: a missing table error would abort the
    // surrounding REPEATABLE READ dump transaction (25P02).
    const exists = await queryRows<{ reg: string | null }>(
      db,
      sql`SELECT to_regclass('"__stackmate_migrations"')::text AS reg`
    );
    if (!exists[0]?.reg) return { schemaVersion: null, migrations: [] };
    const rows = await queryRows<{ tag: string }>(
      db,
      sql`SELECT tag FROM "__stackmate_migrations" ORDER BY id ASC`
    );
    const migrations = rows.map((r) => r.tag);
    return {
      schemaVersion: migrations[migrations.length - 1] ?? null,
      migrations,
    };
  } catch {
    return { schemaVersion: null, migrations: [] };
  }
}

async function loadSchema(db: BackupDb): Promise<{
  extensions: string[];
  sequences: BackupManifest["sequences"];
  tables: BackupTableSchema[];
  triggers: BackupTrigger[];
  primaryKeys: Map<string, string[]>;
}> {
  const extRows = await queryRows<{ extname: string }>(
    db,
    sql`SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname`
  );
  // pg_sequences has sequencename + last_value (NULL until first
  // nextval) and NO is_called — that state lives on the sequence
  // relation itself. List names from pg_sequences, then read each
  // relation for last_value/is_called (never-called: last_value =
  // start value, is_called = false — exactly setval semantics).
  const seqNameRows = await queryRows<{ sequencename: string }>(
    db,
    sql`SELECT sequencename FROM pg_sequences
        WHERE schemaname = 'public' ORDER BY sequencename`
  );
  const seqRows: Array<{
    sequence_name: string;
    last_value: string | null;
    is_called: boolean;
  }> = [];
  for (const { sequencename } of seqNameRows) {
    const state = await queryRows<{
      last_value: string | null;
      is_called: boolean;
    }>(
      db,
      sql.raw(
        `SELECT last_value::text AS last_value, is_called FROM public.${quoteIdent(sequencename)}`
      )
    );
    seqRows.push({
      sequence_name: sequencename,
      last_value: state[0]?.last_value ?? null,
      is_called: state[0]?.is_called ?? false,
    });
  }
  const tableRows = await queryRows<{ table_name: string }>(
    db,
    sql`SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name`
  );
  const triggerRows = await queryRows<BackupTrigger>(
    db,
    sql`SELECT t.tgname AS name, c.relname AS table,
               pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
        ORDER BY c.relname, t.tgname`
  ).catch(() => [] as BackupTrigger[]);
  const tables: BackupTableSchema[] = [];
  const primaryKeys = new Map<string, string[]>();
  for (const { table_name } of tableRows) {
    const columns = await queryRows<{
      name: string;
      udt: string;
      type: string;
      not_null: boolean;
      default_expr: string | null;
      identity: boolean;
    }>(
      db,
      sql`SELECT a.attname AS name,
                 t.typname AS udt,
                 format_type(a.atttypid, a.atttypmod) AS type,
                 a.attnotnull AS not_null,
                 pg_get_expr(d.adbin, d.adrelid) AS default_expr,
                 (a.attidentity <> '') AS identity
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_type t ON t.oid = a.atttypid
          LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE n.nspname = 'public' AND c.relname = ${table_name}
            AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`
    );
    const constraints = await queryRows<BackupConstraint>(
      db,
      sql`SELECT conname AS name, contype AS kind,
                 pg_get_constraintdef(oid) AS definition
          FROM pg_constraint
          WHERE conrelid = ${`public.${table_name}`}::regclass
          ORDER BY contype, conname`
    );
    const pk = constraints.find((c) => c.kind === "p");
    if (pk) {
      const m = /PRIMARY KEY \(([^)]*)\)/i.exec(pk.definition);
      if (m?.[1]) {
        primaryKeys.set(
          table_name,
          m[1].split(",").map((c) => c.trim().replace(/^"|"$/g, ""))
        );
      }
    }
    const indexes = await queryRows<{ name: string; definition: string }>(
      db,
      sql`SELECT indexname AS name, indexdef AS definition
          FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = ${table_name}
            AND indexname NOT IN (
              SELECT conname FROM pg_constraint
              WHERE conrelid = ${`public.${table_name}`}::regclass
            )
          ORDER BY indexname`
    );
    const countRows = await queryRows<{ n: string }>(
      db,
      sql.raw(`SELECT count(*)::text AS n FROM ${quoteIdent(table_name)}`)
    );
    tables.push({
      name: table_name,
      row_count: Number(countRows[0]?.n ?? 0),
      columns: columns.map((c) => ({
        name: c.name,
        udt: c.udt,
        type: c.type,
        not_null: c.not_null,
        default: c.identity ? null : c.default_expr,
        identity: c.identity,
      })),
      constraints,
      indexes,
    });
  }
  return {
    extensions: extRows.map((r) => r.extname),
    sequences: seqRows.map((r) => ({
      name: r.sequence_name,
      last_value: r.last_value,
      is_called: r.is_called,
    })),
    tables,
    triggers: triggerRows,
    primaryKeys,
  };
}

export interface DumpResult {
  sizeBytes: number;
  checksumSha256: string;
  tableCount: number;
  rowCount: number;
  schemaVersion: string | null;
}

/**
 * Stream a full backup into `write` chunk by chunk (batched table
 * reads — the whole DB is never loaded into memory at once).
 */
export interface DumpFileInput {
  key: string;
  contentType: string | null;
  /** Streamed file bytes (R2 object body). */
  body: ReadableStream<Uint8Array>;
}

export async function dumpDatabase(
  db: BackupDb,
  write: (chunk: Uint8Array) => Promise<void>,
  files: DumpFileInput[] = []
): Promise<DumpResult & { fileCount: number }> {
  const encoder = new TextEncoder();
  const payloadHash = createHash("sha256");
  const fileHash = createHash("sha256");
  let sizeBytes = 0;
  let totalRows = 0;

  const emit = async (line: string, inPayload = true): Promise<void> => {
    const bytes = encoder.encode(line + "\n");
    if (inPayload) payloadHash.update(bytes);
    fileHash.update(bytes);
    sizeBytes += bytes.byteLength;
    await write(bytes);
  };

  // H1: one consistent snapshot for schema + counts + rows.
  let schema: Awaited<ReturnType<typeof loadSchema>>;
  let schemaVersion: string | null = null;
  await db.execute(sql.raw("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"));
  // Tx leak guard with backup headroom: R2 writes happen between
  // batches inside this snapshot tx, so idle bound is 5m not 30s;
  // statement bound off for large table scans.
  await db.execute(sql.raw("SET LOCAL idle_in_transaction_session_timeout = '300s'; SET LOCAL statement_timeout = '0'"));
  try {
  const migrationInfo = await loadMigrationInfo(db);
  schemaVersion = migrationInfo.schemaVersion;
  const migrations = migrationInfo.migrations;
  schema = await loadSchema(db);
  const secretsExcluded: string[] = [];
  for (const table of schema.tables) {
    for (const col of table.columns) {
      if (isSecretColumn(table.name, col.name)) {
        secretsExcluded.push(`${table.name}.${col.name}`);
      }
    }
  }
  for (const table of schema.tables) {
    if (EMPTIED_TABLES.has(table.name)) table.row_count = 0;
  }
  const manifest: BackupManifest = {
    type: "manifest",
    format: BACKUP_FORMAT,
    version: BACKUP_FORMAT_VERSION,
    created_at: new Date().toISOString(),
    schema_version: schemaVersion,
    migrations,
    extensions: schema.extensions,
    sequences: schema.sequences,
    tables: schema.tables,
    files: files.map((f) => ({ key: f.key, content_type: f.contentType })),
    triggers: schema.triggers,
    secrets_excluded: secretsExcluded,
    emptied_tables: schema.tables
      .map((t) => t.name)
      .filter((name) => EMPTIED_TABLES.has(name)),
  };
  await emit(JSON.stringify(manifest));

  for (const table of schema.tables) {
    if (EMPTIED_TABLES.has(table.name)) continue;
    const cols = table.columns
      .map((c) => `${quoteIdent(c.name)}::text AS ${quoteIdent(c.name)}`)
      .join(", ");
    const pkCols = schema.primaryKeys.get(table.name) ?? [];
    const keysetCol =
      pkCols.length === 1 &&
      table.columns.some((c) => c.name === pkCols[0])
        ? pkCols[0]!
        : null;
    const keysetUdt = keysetCol
      ? table.columns.find((c) => c.name === keysetCol)!.udt
      : null;
    let emitted = 0;
    let lastKey: string | null = null;
    for (;;) {
      // Keyset pagination on the PK in its NATIVE type (a text
      // compare would mis-order numeric PKs: '10' < '2'). No PK:
      // one scan — still
      // inside the REPEATABLE READ snapshot, never OFFSET/ctid.
      const rows: Array<Record<string, string | null>> = keysetCol
        ? await queryRows<Record<string, string | null>>(
            db,
            lastKey === null
              ? sql.raw(
                  `SELECT ${cols} FROM ${quoteIdent(table.name)} ORDER BY ${quoteIdent(keysetCol)} LIMIT ${BACKUP_BATCH_ROWS}`
                )
              : sql`SELECT ${sql.raw(cols)} FROM ${sql.raw(quoteIdent(table.name))} WHERE ${sql.raw(quoteIdent(keysetCol))} > ${lastKey}::${sql.raw(keysetUdt!)} ORDER BY ${sql.raw(quoteIdent(keysetCol))} LIMIT ${BACKUP_BATCH_ROWS}`
          )
        : await queryRows<Record<string, string | null>>(
            db,
            sql.raw(`SELECT ${cols} FROM ${quoteIdent(table.name)}`)
          );
      if (rows.length === 0) break;
      const values = rows.map((row, rowIdx) =>
        table.columns.map((c) => {
          if (isSecretColumn(table.name, c.name)) {
            return c.not_null ? `REDACTED-${emitted + rowIdx}` : null;
          }
          const value = row[c.name] ?? null;
          return value !== null && c.udt === "jsonb" ? redactJsonbSecrets(value) : value;
        })
      );
      await emit(
        JSON.stringify({ type: "rows", table: table.name, rows: values })
      );
      totalRows += rows.length;
      emitted += rows.length;
      if (!keysetCol || rows.length < BACKUP_BATCH_ROWS) break;
      lastKey = rows[rows.length - 1]?.[keysetCol] ?? null;
      if (lastKey === null) break;
    }
    if (emitted !== table.row_count) {
      throw new AppError(
        "BACKUP_FAILED",
        `Backup snapshot inconsistency in table ${table.name}: manifest count ${table.row_count} but emitted ${emitted} rows. Backup aborted; no file was finalized.`,
        500
      );
    }
  }
  await db.execute(sql.raw("COMMIT"));
  } catch (err) {
    await db.execute(sql.raw("ROLLBACK")).catch(() => {});
    throw err;
  }

  for (const file of files) {
    const fileHash = createHash("sha256");
    let fileSize = 0;
    const reader = file.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      fileHash.update(value);
      fileSize += value.byteLength;
      // 512KB base64 chunks keep lines bounded.
      for (let i = 0; i < value.byteLength; i += 512 * 1024) {
        const slice = value.subarray(i, i + 512 * 1024);
        let binary = "";
        for (const byte of slice) binary += String.fromCharCode(byte);
        await emit(
          JSON.stringify({
            type: "file_chunk",
            key: file.key,
            data: btoa(binary),
          })
        );
      }
    }
    await emit(
      JSON.stringify({
        type: "file_end",
        key: file.key,
        size: fileSize,
        sha256: fileHash.digest("hex"),
      })
    );
  }

  await emit(
    JSON.stringify({
      type: "checksum",
      sha256: payloadHash.digest("hex"),
      tables: schema.tables.length,
      rows: totalRows,
    }),
    false
  );

  return {
    sizeBytes,
    checksumSha256: fileHash.digest("hex"),
    tableCount: schema.tables.length,
    rowCount: totalRows,
    schemaVersion,
    fileCount: files.length,
  };
}

/* ------------------------------------------------------------------ */
/* H3: restore DDL allowlist. A backup file is untrusted input: its   */
/* manifest DDL (types, defaults, constraints, indexes, extensions,  */
/* triggers) is validated against strict allowlists in              */
/* parseBackupFile, BEFORE any DB write. Anything outside the shapes */
/* pg_catalog actually emits for this schema is rejected outright —  */
/* a tampered manifest cannot smuggle arbitrary SQL into restore.    */
/* ------------------------------------------------------------------ */

const ALLOWED_EXTENSIONS = new Set(["pg_trgm", "pgcrypto"]);
const ALLOWED_UDT = new Set([
  "uuid", "text", "varchar", "bpchar", "bool", "int2", "int4", "int8",
  "numeric", "float4", "float8", "date", "timestamptz", "timestamp",
  "jsonb", "json", "bytea", "_text", "_varchar", "_uuid", "_int4", "_int8",
]);
const ALLOWED_TYPE_RE =
  /^(uuid|text|boolean|integer|bigint|smallint|date|jsonb|json|bytea|double precision|real|character varying\(\d+\)|character\(\d+\)|numeric(\(\d+(,\s*\d+)?\))?|timestamp (with|without) time zone)(\[\])?$/;
const ALLOWED_DEFAULT_RES = [
  /^now\(\)$/i,
  /^CURRENT_TIMESTAMP$/i,
  /^gen_random_uuid\(\)$/i,
  /^(true|false)$/i,
  /^-?\d+(\.\d+)?$/,
  /^'(?:[^']|'')*'(::[a-z_][a-z0-9_]*( [a-z_][a-z0-9_]*)*(\[\])?)?$/,
  /^nextval\('[a-z_][a-z0-9_]*'::regclass\)$/,
  /^'[^']*'::timestamp( with time zone)?$/,
];
const IDENT_LIST_RE = /^"?[a-z_][a-z0-9_]*"?(\s*,\s*"?[a-z_][a-z0-9_]*"?)*$/;

function ddlReject(what: string): never {
  throw new AppError(
    "VALIDATION_ERROR",
    `Backup manifest contains disallowed DDL (${what}). Database untouched.`,
    422
  );
}

function validateCheckExpr(expr: string): void {
  if (/;|--|\/\*|\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bDROP\b/i.test(expr)) {
    ddlReject("check constraint");
  }
  // Only pure scalar functions this schema uses in CHECKs.
  for (const m of expr.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)) {
    if (!["lower", "upper", "length", "btrim", "coalesce", "abs", "any", "array", "and", "or", "not", "in", "is", "between", "case", "when"].includes(m[1]!.toLowerCase())) {
      ddlReject(`check function ${m[1]}`);
    }
  }
}

export function validateManifestDdl(manifest: BackupManifest): void {
  for (const ext of manifest.extensions ?? []) {
    if (!ALLOWED_EXTENSIONS.has(ext)) ddlReject(`extension ${ext}`);
  }
  for (const seq of manifest.sequences ?? []) {
    if (!IDENT_RE.test(seq.name)) ddlReject(`sequence ${seq.name}`);
    if (
      seq.last_value !== null &&
      seq.last_value !== undefined &&
      !/^-?\d+$/.test(String(seq.last_value))
    ) {
      ddlReject(`sequence value ${seq.name}`);
    }
  }
  const tableNames = new Set(manifest.tables.map((t) => t.name));
  for (const table of manifest.tables) {
    if (!Number.isInteger(table.row_count) || table.row_count < 0) {
      ddlReject(`row_count ${table.name}`);
    }
    const colNames = new Set<string>();
    for (const col of table.columns) {
      if (colNames.has(col.name)) ddlReject(`duplicate column ${table.name}.${col.name}`);
      colNames.add(col.name);
      if (!ALLOWED_UDT.has(col.udt)) ddlReject(`column type ${table.name}.${col.name}:${col.udt}`);
      if (!ALLOWED_TYPE_RE.test(col.type)) ddlReject(`column type ${table.name}.${col.name}:${col.type}`);
      if (col.default !== null && col.default !== undefined) {
        if (!ALLOWED_DEFAULT_RES.some((re) => re.test(col.default!.trim()))) {
          ddlReject(`column default ${table.name}.${col.name}`);
        }
      }
    }
    for (const con of table.constraints ?? []) {
      if (!IDENT_RE.test(con.name)) ddlReject(`constraint name ${con.name}`);
      const def = con.definition.trim();
      if (con.kind === "p" || con.kind === "u") {
        const m = /^(PRIMARY KEY|UNIQUE) \(([^)]*)\)$/i.exec(def);
        if (!m || !IDENT_LIST_RE.test(m[2]!)) ddlReject(`constraint ${con.name}`);
      } else if (con.kind === "f") {
        const m =
          /^FOREIGN KEY \(([^)]*)\) REFERENCES (?:public\.)?"?([a-z_][a-z0-9_]*)"?\(([^)]*)\)( ON DELETE (CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION))?( ON UPDATE (CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION))?( DEFERRABLE( INITIALLY (DEFERRED|IMMEDIATE))?)?$/i.exec(def);
        if (!m || !IDENT_LIST_RE.test(m[1]!) || !IDENT_LIST_RE.test(m[3]!)) {
          ddlReject(`foreign key ${con.name}`);
        }
        // Referenced table must be in the backup (self-reference ok).
        if (!tableNames.has(m[2]!)) ddlReject(`foreign key target ${con.name}`);
      } else if (con.kind === "c") {
        const m = /^CHECK \((.+)\)$/is.exec(def);
        if (!m) ddlReject(`check ${con.name}`);
        validateCheckExpr(m[1]!);
      } else {
        ddlReject(`constraint kind ${con.kind}`);
      }
    }
    for (const idx of table.indexes ?? []) {
      if (!IDENT_RE.test(idx.name)) ddlReject(`index name ${idx.name}`);
      const m =
        /^CREATE (UNIQUE )?INDEX "?([a-z_][a-z0-9_]*)"? ON (?:public\.)?"?([a-z_][a-z0-9_]*)"? USING (btree|gin) \((.+?)\)( WHERE (.+))?$/i.exec(
          idx.definition.trim()
        );
      if (!m || m[2] !== idx.name || m[3] !== table.name) {
        ddlReject(`index ${idx.name}`);
      }
      for (const part of m[5]!.split(",")) {
        const item = part.trim();
        if (
          !/^"?[a-z_][a-z0-9_]*"?( (ASC|DESC))?( NULLS (FIRST|LAST))?( gin_trgm_ops)?$/i.test(item) &&
          !/^lower\(\(?\"?[a-z_][a-z0-9_]*\"?\)?(::text)?\)$/i.test(item) &&
          !/^\(true\)$/i.test(item) &&
          !/^"?[a-z_][a-z0-9_]*"?::text( gin_trgm_ops)?$/i.test(item)
        ) {
          ddlReject(`index column ${idx.name}:${item}`);
        }
      }
      if (m[7]) validateCheckExpr(m[7]);
    }
  }
  for (const trg of manifest.triggers ?? []) {
    if (!KNOWN_IMMUTABLE_TRIGGERS[trg.name] || KNOWN_IMMUTABLE_TRIGGERS[trg.name] !== trg.table) {
      ddlReject(`trigger ${trg.name}`);
    }
    if (
      !new RegExp(
        `^CREATE TRIGGER ${trg.name} BEFORE (UPDATE OR DELETE|DELETE OR UPDATE) ON (public\\.)?"?${trg.table}"? FOR EACH ROW EXECUTE (FUNCTION|PROCEDURE) (public\\.)?prevent_immutable_record_mutation\\(\\)$`,
        "i"
      ).test(trg.definition.trim())
    ) {
      ddlReject(`trigger definition ${trg.name}`);
    }
  }
}

/** Immutability triggers from migration 0000 (name -> table). */
export const KNOWN_IMMUTABLE_TRIGGERS: Record<string, string> = {
  trg_immutable_order_item_snapshots: "order_item_entitlement_snapshots",
  trg_immutable_order_item_snapshot_items: "order_item_entitlement_snapshot_items",
  trg_immutable_license_snapshots: "license_entitlement_snapshots",
  trg_immutable_license_snapshot_items: "license_entitlement_snapshot_items",
  trg_immutable_payment_verification_logs: "payment_verification_logs",
  trg_immutable_audit_logs: "audit_logs",
};

export interface ParsedBackup {
  manifest: BackupManifest;
  rowsByTable: Map<string, Array<Array<string | null>>>;
  totalRows: number;
  files: Array<{
    key: string;
    contentType: string | null;
    bytes: Uint8Array;
  }>;
}

/**
 * Parse + validate a backup file WITHOUT touching the database.
 * Throws AppError(422) with a clear message on any problem.
 */
export function parseBackupFile(bytes: Uint8Array): ParsedBackup {
  const text = new TextDecoder().decode(bytes);
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  if (lines.length < 2) {
    throw new AppError("VALIDATION_ERROR", "Backup file is empty or truncated.", 422);
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(lines[0]!) as BackupManifest;
  } catch {
    throw new AppError("VALIDATION_ERROR", "Backup file is not a StackMate backup (bad manifest).", 422);
  }
  if (manifest.type !== "manifest" || manifest.format !== BACKUP_FORMAT) {
    throw new AppError("VALIDATION_ERROR", "Backup file is not a StackMate backup.", 422);
  }
  if (manifest.version !== BACKUP_FORMAT_VERSION) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Unsupported backup format version ${manifest.version}; this app reads version ${BACKUP_FORMAT_VERSION}.`,
      422
    );
  }
  if (!Array.isArray(manifest.tables) || manifest.tables.length === 0) {
    throw new AppError("VALIDATION_ERROR", "Backup manifest lists no tables.", 422);
  }
  for (const table of manifest.tables) {
    quoteIdent(table.name);
    if (!Array.isArray(table.columns) || table.columns.length === 0) {
      throw new AppError("VALIDATION_ERROR", `Backup table ${table.name} has no columns.`, 422);
    }
    for (const col of table.columns) quoteIdent(col.name);
  }
  validateManifestDdl(manifest);

  let checksumLine: { type: string; sha256: string; tables: number; rows: number };
  try {
    checksumLine = JSON.parse(lines[lines.length - 1]!);
  } catch {
    throw new AppError("VALIDATION_ERROR", "Backup file is truncated (no checksum line).", 422);
  }
  if (checksumLine.type !== "checksum" || typeof checksumLine.sha256 !== "string") {
    throw new AppError("VALIDATION_ERROR", "Backup file is truncated (no checksum line).", 422);
  }
  const payload = lines.slice(0, -1).join("\n") + "\n";
  const actual = createHash("sha256").update(payload, "utf8").digest("hex");
  if (actual !== checksumLine.sha256) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Backup file checksum mismatch — the file is corrupt or was modified. Database untouched.",
      422
    );
  }

  const known = new Map(manifest.tables.map((t) => [t.name, t]));
  const rowsByTable = new Map<string, Array<Array<string | null>>>();
  const fileChunks = new Map<string, Uint8Array[]>();
  const fileEnds = new Map<string, { size: number; sha256: string }>();
  let totalRows = 0;
  for (const line of lines.slice(1, -1)) {
    let parsed: {
      type: string;
      table: string;
      rows: Array<Array<string | null>>;
      key?: string;
      data?: string;
      size?: number;
      sha256?: string;
    };
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new AppError("VALIDATION_ERROR", "Backup file contains a corrupt data line.", 422);
    }
    if (parsed.type === "file_chunk" && parsed.key && typeof parsed.data === "string") {
      if (parsed.key.startsWith("backups/") || parsed.key.includes("..")) {
        throw new AppError("VALIDATION_ERROR", "Backup file contains an unsafe file key.", 422);
      }
      const binary = atob(parsed.data);
      const chunk = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) chunk[i] = binary.charCodeAt(i);
      const existing = fileChunks.get(parsed.key) ?? [];
      existing.push(chunk);
      fileChunks.set(parsed.key, existing);
      continue;
    }
    if (parsed.type === "file_end" && parsed.key) {
      fileEnds.set(parsed.key, {
        size: parsed.size ?? -1,
        sha256: parsed.sha256 ?? "",
      });
      continue;
    }
    if (parsed.type !== "rows" || !known.has(parsed.table) || !Array.isArray(parsed.rows)) {
      throw new AppError("VALIDATION_ERROR", "Backup file contains unexpected data.", 422);
    }
    const width = known.get(parsed.table)!.columns.length;
    for (const row of parsed.rows) {
      if (!Array.isArray(row) || row.length !== width) {
        throw new AppError(
          "VALIDATION_ERROR",
          `Backup row width mismatch in table ${parsed.table}.`,
          422
        );
      }
    }
    const existing = rowsByTable.get(parsed.table) ?? [];
    existing.push(...parsed.rows);
    rowsByTable.set(parsed.table, existing);
    totalRows += parsed.rows.length;
  }
  if (checksumLine.rows !== totalRows || checksumLine.tables !== manifest.tables.length) {
    throw new AppError("VALIDATION_ERROR", "Backup file row/table counts do not match its checksum line.", 422);
  }
  // H1: per-table manifest row_count must match the rows present.
  for (const table of manifest.tables) {
    const present = rowsByTable.get(table.name)?.length ?? 0;
    if (present !== table.row_count) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Backup manifest row_count for ${table.name} is ${table.row_count} but the file carries ${present} rows. Database untouched.`,
        422
      );
    }
  }
  const files: ParsedBackup["files"] = [];
  for (const entry of manifest.files ?? []) {
    const chunks = fileChunks.get(entry.key) ?? [];
    const end = fileEnds.get(entry.key);
    const size = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (!end || end.size !== size || end.sha256 !== sha) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Backup file entry ${entry.key} failed its checksum. Database untouched.`,
        422
      );
    }
    files.push({ key: entry.key, contentType: entry.content_type, bytes });
  }
  return { manifest, rowsByTable, totalRows, files };
}

function createTableSql(table: BackupTableSchema): string {
  const parts = table.columns.map((c) => {
    let def = `${quoteIdent(c.name)} ${c.type}`;
    if (c.identity) def += " GENERATED BY DEFAULT AS IDENTITY";
    else if (c.default) def += ` DEFAULT ${c.default}`;
    if (c.not_null) def += " NOT NULL";
    return def;
  });
  for (const con of table.constraints) {
    if (con.kind === "f") continue; // FKs added after all tables exist
    parts.push(`CONSTRAINT ${quoteIdent(con.name)} ${con.definition}`);
  }
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(table.name)} (${parts.join(", ")})`;
}

/** Parent-first order from FK definitions (fallback when replica mode is unavailable). */
function topologicalOrder(manifest: BackupManifest): string[] {
  const names = manifest.tables.map((t) => t.name);
  const known = new Set(names);
  const deps = new Map<string, Set<string>>();
  for (const table of manifest.tables) {
    const set = new Set<string>();
    for (const con of table.constraints) {
      if (con.kind !== "f") continue;
      const m = /REFERENCES\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/i.exec(con.definition);
      if (m?.[1] && known.has(m[1]) && m[1] !== table.name) set.add(m[1]);
    }
    deps.set(table.name, set);
  }
  const order: string[] = [];
  const done = new Set<string>();
  let progressed = true;
  while (order.length < names.length && progressed) {
    progressed = false;
    for (const name of names) {
      if (done.has(name)) continue;
      if ([...deps.get(name)!].every((d) => done.has(d))) {
        order.push(name);
        done.add(name);
        progressed = true;
      }
    }
  }
  for (const name of names) if (!done.has(name)) order.push(name);
  return order;
}

export interface RestoreResult {
  tables: number;
  rows: number;
  schemaVersion: string | null;
}

/**
 * Full clean rewrite from a validated backup, in ONE transaction.
 * The caller must have taken a pre-restore snapshot first.
 */
export async function restoreDatabase(
  db: BackupDb,
  parsed: ParsedBackup
): Promise<RestoreResult> {
  const { manifest, rowsByTable } = parsed;
  validateManifestDdl(manifest);
  await db.execute(sql.raw("BEGIN"));
  try {
    await db.execute(sql.raw("SET LOCAL idle_in_transaction_session_timeout = '300s'; SET LOCAL statement_timeout = '0'; SET LOCAL lock_timeout = '60s'"));
    for (const ext of manifest.extensions ?? []) {
      if (!IDENT_RE.test(ext)) continue;
      await db.execute(sql.raw(`CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext)}`));
    }
    for (const seq of manifest.sequences ?? []) {
      await db.execute(
        sql.raw(`CREATE SEQUENCE IF NOT EXISTS ${quoteIdent(seq.name)}`)
      );
    }
    for (const table of manifest.tables) {
      await db.execute(sql.raw(createTableSql(table)));
    }
    // FK constraints that do not exist yet (fresh-install case).
    for (const table of manifest.tables) {
      for (const con of table.constraints) {
        if (con.kind !== "f") continue;
        const existing = await queryRows<{ n: number }>(
          db,
          sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = ${con.name}`
        );
        if ((existing[0]?.n ?? 0) === 0) {
          await db.execute(
            sql.raw(
              `ALTER TABLE ${quoteIdent(table.name)} ADD CONSTRAINT ${quoteIdent(con.name)} ${con.definition}`
            )
          );
        }
      }
    }
    for (const table of manifest.tables) {
      for (const idx of table.indexes ?? []) {
        // indexdef is a full CREATE INDEX statement from pg_indexes;
        // make it idempotent.
        const def = idx.definition.replace(
          /^CREATE (UNIQUE )?INDEX /i,
          "CREATE $1INDEX IF NOT EXISTS "
        );
        await db.execute(sql.raw(def));
      }
    }

    // Disable FK triggers for the rewrite when the role allows it.
    let replicaMode = false;
    await db.execute(sql.raw("SAVEPOINT backup_replica"));
    try {
      await db.execute(sql.raw("SET LOCAL session_replication_role = replica"));
      replicaMode = true;
      await db.execute(sql.raw("RELEASE SAVEPOINT backup_replica"));
    } catch {
      await db.execute(sql.raw("ROLLBACK TO SAVEPOINT backup_replica"));
      await db.execute(sql.raw("RELEASE SAVEPOINT backup_replica"));
    }

    // Clean rewrite: truncate the union of backup tables and every
    // table currently in the target (newer-schema tables the backup
    // predates are emptied too — no half-old data survives).
    const targetTables = await queryRows<{ table_name: string }>(
      db,
      sql`SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    const allTables = [
      ...new Set([
        ...manifest.tables.map((t) => t.name),
        ...targetTables.map((t) => t.table_name),
      ]),
    ].filter((name) => IDENT_RE.test(name));
    await db.execute(
      sql.raw(
        `TRUNCATE TABLE ${allTables.map(quoteIdent).join(", ")} CASCADE`
      )
    );

    const order = replicaMode
      ? manifest.tables.map((t) => t.name)
      : topologicalOrder(manifest);
    const byName = new Map(manifest.tables.map((t) => [t.name, t]));
    let inserted = 0;
    for (const name of order) {
      const table = byName.get(name)!;
      const rows = rowsByTable.get(name) ?? [];
      const colList = table.columns.map((c) => quoteIdent(c.name)).join(", ");
      for (let i = 0; i < rows.length; i += 200) {
        const batch = rows.slice(i, i + 200);
        const valueSql = sql.join(
          batch.map(
            (row) =>
              sql`(${sql.join(
                row.map((value, colIdx) =>
                  value === null
                    ? sql`NULL`
                    : sql`${value}::${sql.raw(table.columns[colIdx]!.udt)}`
                ),
                sql`, `
              )})`
          ),
          sql`, `
        );
        await db.execute(
          sql`INSERT INTO ${sql.raw(quoteIdent(name))} (${sql.raw(colList)}) VALUES ${valueSql}`
        );
        inserted += batch.length;
      }
    }

    for (const seq of manifest.sequences ?? []) {
      if (seq.last_value !== null && seq.last_value !== undefined) {
        await db.execute(
          sql`SELECT setval(${`public.${seq.name}`}::regclass, ${seq.last_value}::bigint, ${seq.is_called})`
        );
      }
    }

    // M8: redacted 2FA handling. two_factor.secret/backup_codes are
    // dumped as REDACTED placeholders, so restored enrolments can
    // never verify. Disable 2FA for everyone and drop the placeholder
    // enrolments; users re-enrol after signing in with a reset
    // password. Recorded in the audit log (insert is allowed by the
    // immutability trigger; update/delete are not).
    const manifestTables = new Set(manifest.tables.map((t) => t.name));
    let twoFactorDisabled = 0;
    if (manifestTables.has("users")) {
      const enabled = await queryRows<{ n: number }>(
        db,
        sql`SELECT count(*)::int AS n FROM "users" WHERE two_factor_enabled = true`
      ).catch(() => [{ n: 0 }]);
      twoFactorDisabled = enabled[0]?.n ?? 0;
      if (manifestTables.has("two_factor")) {
        await db.execute(sql.raw(`DELETE FROM "two_factor"`));
      }
      await db.execute(
        sql.raw(`UPDATE "users" SET two_factor_enabled = false WHERE two_factor_enabled = true`)
      );
      if (manifestTables.has("audit_logs")) {
        await db.execute(sql.raw("SAVEPOINT backup_2fa_audit"));
        try {
          await db.execute(
            sql`INSERT INTO "audit_logs"
                  (id, actor_type, actor_user_id, action, resource_type, resource_id,
                   outcome, changes, created_at)
                VALUES (gen_random_uuid(), 'system', NULL,
                        'backup.restore.two_factor_disabled', 'backup', NULL,
                        'success',
                        ${JSON.stringify({ users_disabled: twoFactorDisabled, reason: "2FA secrets are redacted in backups; enrolments must be recreated after restore." })}::jsonb,
                        now())`
          );
          await db.execute(sql.raw("RELEASE SAVEPOINT backup_2fa_audit"));
        } catch {
          await db.execute(sql.raw("ROLLBACK TO SAVEPOINT backup_2fa_audit"));
          await db.execute(sql.raw("RELEASE SAVEPOINT backup_2fa_audit"));
        }
      }
    }

    // H1: FK re-validation before commit. Replica mode disabled FK
    // triggers during insert, and pre-existing FK constraints were
    // never re-checked against the restored rows. Anti-join every
    // manifest FK; any orphan aborts the whole restore (rollback).
    if (replicaMode) {
      await db.execute(sql.raw("SET LOCAL session_replication_role = origin"));
    }
    for (const table of manifest.tables) {
      for (const con of table.constraints) {
        if (con.kind !== "f") continue;
        const m =
          /^FOREIGN KEY \(([^)]*)\) REFERENCES (?:public\.)?"?([a-z_][a-z0-9_]*)"?\(([^)]*)\)/i.exec(
            con.definition.trim()
          );
        if (!m) continue;
        const childCols = m[1]!.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
        const refTable = m[2]!;
        const refCols = m[3]!.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
        if (childCols.length !== refCols.length) continue;
        const notNull = childCols
          .map((c) => `c.${quoteIdent(c)} IS NOT NULL`)
          .join(" AND ");
        const join = childCols
          .map((c, i) => `p.${quoteIdent(refCols[i]!)} = c.${quoteIdent(c)}`)
          .join(" AND ");
        const orphans = await queryRows<{ n: number }>(
          db,
          sql.raw(
            `SELECT count(*)::int AS n FROM ${quoteIdent(table.name)} c
             WHERE ${notNull}
               AND NOT EXISTS (SELECT 1 FROM ${quoteIdent(refTable)} p WHERE ${join})`
          )
        );
        if ((orphans[0]?.n ?? 0) > 0) {
          throw new AppError(
            "RESTORE_FAILED",
            `Restore aborted: ${orphans[0]!.n} orphan row(s) violate foreign key ${con.name} on ${table.name}. Database rolled back to its pre-restore state.`,
            422
          );
        }
      }
    }

    // M8/S1: recreate immutability triggers + RLS deny-all on a
    // fresh restore (manifest DDL creates bare tables). Known
    // triggers only — validated above; old backups without a
    // triggers list still get the guards for tables they carry.
    const presentTables = new Set(allTables);
    const immutableTables = Object.entries(KNOWN_IMMUTABLE_TRIGGERS).filter(
      ([, table]) => presentTables.has(table)
    );
    if (immutableTables.length > 0) {
      await db.execute(
        sql.raw(
          `CREATE OR REPLACE FUNCTION prevent_immutable_record_mutation()
           RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             RAISE EXCEPTION 'immutable record: % on % is not allowed', TG_OP, TG_TABLE_NAME
               USING ERRCODE = 'raise_exception';
           END;
           $$`
        )
      );
      for (const [trigger, table] of immutableTables) {
        await db.execute(
          sql.raw(`DROP TRIGGER IF EXISTS ${quoteIdent(trigger)} ON ${quoteIdent(table)}`)
        );
        await db.execute(
          sql.raw(
            `CREATE TRIGGER ${quoteIdent(trigger)}
             BEFORE UPDATE OR DELETE ON ${quoteIdent(table)}
             FOR EACH ROW EXECUTE FUNCTION prevent_immutable_record_mutation()`
          )
        );
      }
    }
    const roleRows = await queryRows<{ rolname: string }>(
      db,
      sql`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`
    ).catch(() => [] as Array<{ rolname: string }>);
    for (const name of allTables) {
      await db.execute(
        sql.raw(`ALTER TABLE ${quoteIdent(name)} ENABLE ROW LEVEL SECURITY`)
      );
      await db.execute(sql.raw(`REVOKE ALL ON TABLE ${quoteIdent(name)} FROM PUBLIC`));
      for (const role of roleRows) {
        await db.execute(
          sql.raw(`REVOKE ALL ON TABLE ${quoteIdent(name)} FROM ${quoteIdent(role.rolname)}`)
        );
      }
    }

    await db.execute(sql.raw("COMMIT"));
    return {
      tables: manifest.tables.length,
      rows: inserted,
      schemaVersion: manifest.schema_version,
    };
  } catch (err) {
    await db.execute(sql.raw("ROLLBACK")).catch(() => {});
    throw err;
  }
}
