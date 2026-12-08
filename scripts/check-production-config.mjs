#!/usr/bin/env node
/**
 * Production config guard (Audit Round C P0-2..P0-5).
 * Fails closed BEFORE migrations/backup when production is not yet
 * provisioned: any REPLACE_WITH_* placeholder, a cached Hyperdrive
 * binding, missing same-origin assets, a staging/localhost URL, or
 * a missing/staging BACKUP_R2_BUCKET. Never prints secret values.
 * Usage: node scripts/check-production-config.mjs [wrangler.jsonc]
 * Env: STACKMATE_API_URL, BACKUP_R2_BUCKET (from workflow vars).
 */
import { readFile } from "node:fs/promises";

const path = process.argv[2] ?? "apps/api/wrangler.jsonc";
const raw = await readFile(path, "utf8");
// Strip // comments (JSONC) respecting strings.
let stripped = "";
let inStr = false;
for (let i = 0; i < raw.length; i++) {
  const c = raw[i];
  if (inStr) {
    stripped += c;
    if (c === "\\") { stripped += raw[++i] ?? ""; }
    else if (c === '"') inStr = false;
    continue;
  }
  if (c === '"') { inStr = true; stripped += c; continue; }
  if (c === "/" && raw[i + 1] === "/") { while (i < raw.length && raw[i] !== "\n") i++; stripped += "\n"; continue; }
  stripped += c;
}
const config = JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1"));
const errors = [];

if (/REPLACE_WITH_|replace-with-production/.test(raw)) {
  errors.push("wrangler.jsonc still contains REPLACE_WITH_* placeholders (Hyperdrive ID, R2 bucket, production URL vars). Provision production resources first — see docs/operations/PRODUCTION-CHECKLIST.md.");
}
const hyperdrive = config.hyperdrive ?? [];
if (hyperdrive.some((h) => h.binding === "HYPERDRIVE_CACHED")) {
  errors.push("HYPERDRIVE_CACHED must not be bound in production (P0-2, mirrors staging).");
}
if (!hyperdrive.some((h) => h.binding === "HYPERDRIVE_NO_CACHE" && h.id)) {
  errors.push("HYPERDRIVE_NO_CACHE binding with a real ID is required in production.");
}
if (!config.assets?.directory || config.assets?.binding !== "ASSETS") {
  errors.push("Production Worker must serve the admin SPA same-origin via assets (P0-3).");
}
const bucket = config.r2_buckets?.[0]?.bucket_name ?? "";
if (!bucket || bucket === "stackmate-private-assets" || bucket.startsWith("replace-with-")) {
  errors.push("Production R2 bucket must be distinct from staging's stackmate-private-assets (P0-5).");
}
for (const name of ["BETTER_AUTH_URL", "API_URL", "APP_URL", "TRUSTED_ORIGINS"]) {
  const value = config.vars?.[name] ?? "";
  let parsed = null;
  try { parsed = new URL(value.split(",")[0].trim()); } catch { /* handled below */ }
  if (!parsed || parsed.protocol !== "https:" ||
      ["localhost", "127.0.0.1"].includes(parsed.hostname) ||
      value.includes("staging") || /REPLACE_WITH_|replace-with-production/.test(value)) {
    errors.push(`${name} must be a real https production origin (not localhost/staging/placeholder).`);
  }
}
const apiUrl = process.env.STACKMATE_API_URL ?? "";
if (!apiUrl) {
  errors.push("vars.STACKMATE_API_URL is not set (production environment variable).");
} else {
  let parsed = null;
  try { parsed = new URL(apiUrl); } catch { /* below */ }
  if (!parsed || parsed.protocol !== "https:" || apiUrl.includes("staging") || apiUrl.includes("localhost")) {
    errors.push("vars.STACKMATE_API_URL must be the real https production origin.");
  }
}
const backupBucket = process.env.BACKUP_R2_BUCKET ?? "";
if (!backupBucket) {
  errors.push("vars.BACKUP_R2_BUCKET is not set (pre-deploy backup target).");
} else if (backupBucket === "stackmate-private-assets") {
  errors.push("vars.BACKUP_R2_BUCKET must not be the staging bucket stackmate-private-assets.");
}

if (errors.length > 0) {
  console.error("Production config guard FAILED — production is not provisioned yet:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log("Production config guard passed: no placeholders, no cached Hyperdrive, same-origin assets, distinct R2/backup buckets, https production URLs.");
