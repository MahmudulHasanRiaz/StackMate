/**
 * Migration consistency gate (strengthened Audit Round C M4).
 * Replays migrations in journal order into a FINAL SQL model
 * (create/drop table+column, alter type/nullability, indexes, FKs)
 * and compares it with Drizzle declarations (presence both ways,
 * type family+length, nullability, declared indexes/FKs; `char`
 * builder included). SQL-only items (db/schema/README.md) are
 * allowlisted explicitly. DO-block format() DDL (0033 CHECKs,
 * 0034 RLS) is documented SQL-only and not modelled.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const schemaDir = join(root, "db", "schema");
const migrationsDir = join(root, "db", "migrations");
const journal = JSON.parse(await readFile(join(migrationsDir, "meta", "_journal.json"), "utf8"));
if (!Array.isArray(journal.entries) || journal.entries.length === 0) throw new Error("Migration journal has no entries.");

const seenTags = new Set();
let prevIdx = -1, prevWhen = -1;
const allMigrationSql = [];
for (const entry of journal.entries) {
  if (typeof entry.idx !== "number" || entry.idx <= prevIdx) throw new Error(`Migration journal idx must strictly increase (bad: ${JSON.stringify(entry)}).`);
  if (typeof entry.when === "number" && entry.when <= prevWhen) throw new Error(`Migration journal when must strictly increase, append-only (bad: ${entry.tag}).`);
  prevIdx = entry.idx;
  if (typeof entry.when === "number") prevWhen = entry.when;
  if (seenTags.has(entry.tag)) throw new Error(`Duplicate migration journal tag: ${entry.tag}`);
  seenTags.add(entry.tag);
  const sqlContent = await readFile(join(migrationsDir, `${entry.tag}.sql`), "utf8");
  if (sqlContent.trim().length < 50) throw new Error(`Migration file ${entry.tag}.sql is unexpectedly empty.`);
  allMigrationSql.push({ tag: entry.tag, sql: sqlContent });
}
for (const f of await readdir(migrationsDir)) {
  if (f.endsWith(".sql") && !seenTags.has(f.replace(/\.sql$/, ""))) {
    throw new Error(`Migration file ${f} exists on disk but is missing from db/migrations/meta/_journal.json.`);
  }
}

function stripSqlComments(sql) {
  let out = "", i = 0;
  while (i < sql.length) {
    const c = sql[i], next = sql[i + 1] ?? "";
    if (c === "'") {
      out += c; i++;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === "'" && sql[i + 1] === "'") { out += "'"; i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "-" && next === "-") { while (i < sql.length && sql[i] !== "\n") i++; continue; }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2; out += " "; continue;
    }
    out += c; i++;
  }
  return out;
}
function splitTopLevel(body) {
  const parts = []; let depth = 0, cur = "", inStr = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inStr) {
      cur += c;
      if (c === "'" && body[i + 1] === "'") { cur += "'"; i++; }
      else if (c === "'") inStr = false;
      continue;
    }
    if (c === "'") { inStr = true; cur += c; continue; }
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}
function parenBody(sql, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < sql.length; i++) {
    if (sql[i] === "(") depth++;
    else if (sql[i] === ")") { depth--; if (depth === 0) return sql.slice(openIdx + 1, i); }
  }
  return null;
}
const TYPE_RE = /^(uuid|text|varchar\(\d+\)|varchar|char\(\d+\)|char|boolean|integer|bigint|smallint|serial|bigserial|timestamptz|timestamp|date|jsonb|json|numeric(\(\d+(,\s*\d+)?\))?|double precision|bytea)(\[\])?/i;
function normalizeType(raw) {
  let t = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (t === "serial") t = "integer";
  if (t === "bigserial") t = "bigint";
  if (t.startsWith("timestamp")) t = "timestamptz";
  return t;
}
function parseColumnDef(def) {
  const m = /^"([a-z0-9_]+)"\s+(.+)$/is.exec(def.trim());
  if (!m) return null;
  const rest = m[2].trim();
  const tm = TYPE_RE.exec(rest);
  if (!tm) return null;
  const tail = rest.slice(tm[0].length);
  const ref = /REFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(\s*"?([a-z0-9_]+)"?\s*\)/i.exec(tail);
  return {
    name: m[1], type: normalizeType(tm[0]),
    notNull: /\bNOT\s+NULL\b/i.test(tail) || /\bPRIMARY\s+KEY\b/i.test(tail),
    ref: ref ? `${ref[1]}.${ref[2]}` : null,
  };
}

const sqlTables = new Map();
const sqlIndexes = new Map();
function ensureTable(name) {
  if (!sqlTables.has(name)) sqlTables.set(name, { columns: new Map(), indexes: new Map(), fks: new Set() });
  return sqlTables.get(name);
}
for (const { sql: rawSql } of allMigrationSql) {
  const sql = stripSqlComments(rawSql);
  for (const m of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"([a-z0-9_]+)"\s*\(/gi)) {
    const table = ensureTable(m[1]);
    const body = parenBody(sql, m.index + m[0].length - 1);
    if (body === null) throw new Error(`Cannot parse CREATE TABLE "${m[1]}": unbalanced parentheses.`);
    for (const part of splitTopLevel(body)) {
      const col = parseColumnDef(part);
      if (col) { table.columns.set(col.name, col); if (col.ref) table.fks.add(`${col.name}->${col.ref}`); continue; }
      const fk = /FOREIGN\s+KEY\s*\(\s*"?([a-z0-9_]+)"?\s*\)\s*REFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(\s*"?([a-z0-9_]+)"?\s*\)/i.exec(part);
      if (fk) { table.fks.add(`${fk[1]}->${fk[2]}.${fk[3]}`); continue; }
      const pk = /^PRIMARY\s+KEY\s*\(([^)]*)\)/i.exec(part);
      if (pk) for (const c of pk[1].split(",").map((x) => x.trim().replace(/"/g, ""))) {
        const e = table.columns.get(c); if (e) e.notNull = true;
      }
    }
  }
  for (const m of sql.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"([a-z0-9_]+)"/gi)) {
    const t = sqlTables.get(m[1]);
    if (t) for (const idx of t.indexes.keys()) sqlIndexes.delete(idx);
    sqlTables.delete(m[1]);
    // FKs pointing at a dropped table die with it (DROP TABLE CASCADE
    // / constraint drop in the same migration).
    for (const t of sqlTables.values()) {
      for (const fk of [...t.fks]) if (fk.includes(`->${m[1]}.`)) t.fks.delete(fk);
    }
  }
  for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?"([a-z0-9_]+)"\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?("[a-z0-9_]+"[^;]*)/gi)) {
    const table = ensureTable(m[1]);
    const col = parseColumnDef(splitTopLevel(m[2])[0] ?? "");
    if (col && !table.columns.has(col.name)) {
      table.columns.set(col.name, col);
      if (col.ref) table.fks.add(`${col.name}->${col.ref}`);
    }
  }
  for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?"([a-z0-9_]+)"\s+DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?"([a-z0-9_]+)"/gi)) {
    sqlTables.get(m[1])?.columns.delete(m[2]);
  }
  for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?"([a-z0-9_]+)"\s+ALTER\s+COLUMN\s+"([a-z0-9_]+)"\s+(TYPE\s+([a-z]+(?:\(\d+\))?)|DROP\s+NOT\s+NULL|SET\s+NOT\s+NULL)/gi)) {
    const col = sqlTables.get(m[1])?.columns.get(m[2]);
    if (!col) continue;
    if (m[4]) col.type = normalizeType(m[4]);
    else col.notNull = !/DROP/i.test(m[3]);
  }
  for (const m of sql.matchAll(/ALTER\s+TABLE\s+(?:ONLY\s+)?"([a-z0-9_]+)"\s+ADD\s+CONSTRAINT\s+"[a-z0-9_]+"\s+FOREIGN\s+KEY\s*\(\s*"?([a-z0-9_]+)"?\s*\)\s*REFERENCES\s+(?:public\.)?"?([a-z0-9_]+)"?\s*\(\s*"?([a-z0-9_]+)"?\s*\)/gi)) {
    ensureTable(m[1]).fks.add(`${m[2]}->${m[3]}.${m[4]}`);
  }
  for (const m of sql.matchAll(/CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"([a-z0-9_]+)"\s+ON\s+(?:public\.)?"?([a-z0-9_]+)"?\s*(?:USING\s+\w+\s*)?\(([^)]*)\)/gi)) {
    const table = sqlTables.get(m[3]);
    if (!table) continue;
    table.indexes.set(m[2], { unique: Boolean(m[1]) });
    sqlIndexes.set(m[2], m[3]);
  }
  for (const m of sql.matchAll(/DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(?:public\.)?"?([a-z0-9_]+)"?/gi)) {
    const t = sqlIndexes.get(m[1]);
    if (t) sqlTables.get(t)?.indexes.delete(m[1]);
    sqlIndexes.delete(m[1]);
  }
}

const schemaFiles = (await readdir(schemaDir)).filter((f) => f.endsWith(".ts") && f !== "index.ts");
const varToTable = new Map();
const declared = new Map();
const BUILDER_TYPE = { uuid: "uuid", text: "text", boolean: "boolean", integer: "integer", bigint: "bigint", date: "date", jsonb: "jsonb", timestamp: "timestamptz" };
const contents = new Map();
for (const file of schemaFiles) {
  const content = await readFile(join(schemaDir, file), "utf8");
  contents.set(file, content);
  for (const m of content.matchAll(/export\s+const\s+(\w+)\s*=\s*pgTable\(\s*"([a-z0-9_]+)"/g)) varToTable.set(m[1], m[2]);
}
for (const file of schemaFiles) {
  const content = contents.get(file);
  for (const m of content.matchAll(/pgTable\(\s*"([a-z0-9_]+)"\s*,/g)) {
    const table = m[1];
    const braceStart = content.indexOf("{", m.index + m[0].length);
    let depth = 0, end = -1;
    for (let i = braceStart; i < content.length; i++) {
      if (content[i] === "{") depth++;
      else if (content[i] === "}") { depth--; if (depth === 0) { end = i; break; } }
    }
    if (braceStart === -1 || end === -1) throw new Error(`Cannot parse pgTable("${table}") in db/schema/${file}.`);
    // Strip // comments: a comment mentioning .references(...) must
    // not be parsed as a declaration (signing_keys supersedes note).
    const body = content.slice(braceStart, end).replace(/\/\/[^\n]*/g, "");
    let callDepth = 0, callEnd = content.length;
    const callStart = content.indexOf("(", m.index);
    for (let i = callStart; i < content.length; i++) {
      if (content[i] === "(") callDepth++;
      else if (content[i] === ")") { callDepth--; if (callDepth === 0) { callEnd = i; break; } }
    }
    const extras = content.slice(end, callEnd);
    const entry = declared.get(table) ?? { file, columns: new Map(), indexes: new Map(), fks: new Set(), props: new Map() };
    const matches = [...body.matchAll(/(\w+)\s*:\s*(uuid|text|varchar|char|boolean|integer|bigint|timestamp|date|jsonb)\s*\(\s*"([a-z0-9_]+)"([^)]*)\)/g)];
    matches.forEach((c, idx) => {
      const [, prop, builder, colName, args] = c;
      const chain = body.slice(c.index + c[0].length, idx + 1 < matches.length ? matches[idx + 1].index : body.length);
      let type = BUILDER_TYPE[builder];
      if (builder === "varchar" || builder === "char") {
        const len = /length:\s*(\d+)/.exec(args);
        type = len ? `${builder}(${len[1]})` : builder;
      }
      if (/\.array\(\)/.test(chain)) type += "[]";
      entry.props.set(prop, colName);
      entry.columns.set(colName, {
        type,
        notNull: /\.notNull\(\)/.test(chain) || /\.primaryKey\(\)/.test(chain),
      });
      const ref = /\.references\(\s*\(\)(?::\s*AnyPgColumn)?\s*=>\s*(\w+)\.(\w+)/.exec(chain);
      if (ref) entry.fks.add(`${colName}->${ref[1]}.${ref[2]}`);
    });
    if (entry.columns.size === 0) throw new Error(`Cannot parse pgTable("${table}") in db/schema/${file}: no columns extracted.`);
    for (const im of extras.matchAll(/(uniqueIndex|index)\(\s*"([a-z0-9_]+)"\s*\)\s*\.on\(/g)) {
      entry.indexes.set(im[2], { unique: im[1] === "uniqueIndex" });
    }
    declared.set(table, entry);
  }
}
for (const entry of declared.values()) {
  const resolved = new Set();
  for (const fk of entry.fks) {
    const [col, target] = fk.split("->");
    const [varName, prop] = target.split(".");
    const targetTable = varToTable.get(varName);
    const targetCol = targetTable ? declared.get(targetTable)?.props.get(prop) : null;
    if (targetTable && targetCol) resolved.add(`${col}->${targetTable}.${targetCol}`);
  }
  entry.fks = resolved;
}

const SQL_ONLY_FKS = new Set([
  "product_packages.current_version_id->package_versions.id",
  "licenses.current_entitlement_snapshot_id->license_entitlement_snapshots.id",
  "signing_keys.supersedes_key_id->signing_keys.key_id",
  "leads.converted_order_id->orders.id",
  "subscription_periods.invoice_id->invoices.id",
  "subscription_periods.payment_transaction_id->payment_transactions.id",
]);

const errors = [];
for (const [table, entry] of declared) {
  const sqlTable = sqlTables.get(table);
  if (!sqlTable) { errors.push(`table '${table}' declared in db/schema/${entry.file} missing from final SQL model (never created or dropped)`); continue; }
  for (const [col, decl] of entry.columns) {
    const sqlCol = sqlTable.columns.get(col);
    if (!sqlCol) { errors.push(`'${table}.${col}': declared in schema but missing from final SQL model`); continue; }
    if (sqlCol.type !== decl.type) errors.push(`'${table}.${col}': type drift — schema ${decl.type}, SQL ${sqlCol.type}`);
    if (sqlCol.notNull !== decl.notNull) errors.push(`'${table}.${col}': nullability drift — schema ${decl.notNull ? "NOT NULL" : "nullable"}, SQL ${sqlCol.notNull ? "NOT NULL" : "nullable"}`);
  }
  for (const col of sqlTable.columns.keys()) {
    if (!entry.columns.has(col)) errors.push(`'${table}.${col}': present in final SQL model but not declared in schema`);
  }
  for (const [name, idx] of entry.indexes) {
    const sqlIdx = sqlTable.indexes.get(name);
    if (!sqlIdx) errors.push(`index '${name}' on '${table}' declared in schema but missing from SQL migrations`);
    else if (sqlIdx.unique !== idx.unique) errors.push(`index '${name}' on '${table}': uniqueness drift`);
  }
  for (const fk of entry.fks) {
    if (!sqlTable.fks.has(fk)) errors.push(`FK '${table}.${fk}' declared in schema but missing from SQL migrations`);
  }
  for (const fk of sqlTable.fks) {
    if (!entry.fks.has(fk) && !SQL_ONLY_FKS.has(`${table}.${fk}`)) {
      errors.push(`FK '${table}.${fk}' present in SQL but not declared in schema (declare it or allowlist with README note)`);
    }
  }
}
for (const table of sqlTables.keys()) {
  if (!declared.has(table)) errors.push(`table '${table}' present in final SQL model but not declared in db/schema`);
}
if (errors.length > 0) throw new Error(`Migration drift detected:\n  - ${errors.join("\n  - ")}`);
console.log(`Migration consistency check passed: ${declared.size} Drizzle tables verified against final SQL model replayed from ${allMigrationSql.length} migrations (${allMigrationSql[0].tag}..${allMigrationSql[allMigrationSql.length - 1].tag}) — tables, columns, types, nullability, indexes, FKs.`);
