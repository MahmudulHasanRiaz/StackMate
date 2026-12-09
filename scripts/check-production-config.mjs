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
// Boss decision 2026-12-09: production primary origin is exactly
// https://stackmate.commercians.com; sm.commercians.com only
// 308-redirects to it and must never be a trusted origin.
const PRODUCTION_ORIGIN = "https://stackmate.commercians.com";
for (const name of ["BETTER_AUTH_URL", "API_URL", "APP_URL", "TRUSTED_ORIGINS"]) {
  const value = config.vars?.[name] ?? "";
  if (value !== PRODUCTION_ORIGIN) {
    errors.push(`${name} must be exactly ${PRODUCTION_ORIGIN} (Boss-decided primary origin; sm.commercians.com is redirect-only).`);
  }
}
const routePatterns = (config.routes ?? [])
  .filter((r) => r && r.custom_domain === true)
  .map((r) => r.pattern);
for (const host of ["stackmate.commercians.com", "sm.commercians.com"]) {
  if (!routePatterns.includes(host)) {
    errors.push(`Production routes must include Custom Domain ${host}.`);
  }
}
// routes is inheritable: env.staging must override with [] or a
// staging deploy steals the production Custom Domains.
if (!Array.isArray(config.env?.staging?.routes) || config.env.staging.routes.length !== 0) {
  errors.push('env.staging.routes must be [] so staging deploys never inherit production Custom Domains.');
}
const apiUrl = process.env.STACKMATE_API_URL ?? "";
if (!apiUrl) {
  errors.push("vars.STACKMATE_API_URL is not set (production environment variable).");
} else {
  let parsed = null;
  try { parsed = new URL(apiUrl); } catch { /* below */ }
  if (!parsed || apiUrl !== "https://stackmate.commercians.com") {
    errors.push("vars.STACKMATE_API_URL must be exactly https://stackmate.commercians.com.");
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
console.log("Production config guard passed: no placeholders, no cached Hyperdrive, same-origin assets, distinct R2/backup buckets, primary origin + Custom Domains exact, staging routes isolated.");
