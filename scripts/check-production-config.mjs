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
import { evaluateResourceBudget } from "./resource-budget.mjs";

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
  errors.push("wrangler.jsonc still contains REPLACE_WITH_* placeholders (Hyperdrive ID, R2 bucket, CANONICAL_HOST). Provision production resources first — see docs/operations/PRODUCTION-CHECKLIST.md.");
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
// vars.R2_BUCKET_NAME is what Settings → Storage displays and what
// stored-object metadata records; env.ts defaults it to the STAGING
// name when unset (prod showed stackmate-private-assets while bound
// to stackmate-prod-private-assets, 2026-12-16). It must be set per
// environment and equal that env's bound bucket_name.
if (config.vars?.R2_BUCKET_NAME !== bucket) {
  errors.push(`vars.R2_BUCKET_NAME ('${config.vars?.R2_BUCKET_NAME ?? ""}') must equal the production r2_buckets bucket_name ('${bucket}').`);
}
for (const [envName, envCfg] of Object.entries(config.env ?? {})) {
  const envBucket = envCfg?.r2_buckets?.[0]?.bucket_name;
  if (envBucket && envCfg?.vars?.R2_BUCKET_NAME !== envBucket) {
    errors.push(`env.${envName}.vars.R2_BUCKET_NAME ('${envCfg?.vars?.R2_BUCKET_NAME ?? ""}') must equal env.${envName} r2_buckets bucket_name ('${envBucket}').`);
  }
}
// Domain is deployment config, never hardcoded (Boss
// 2026-12-09): validate SHAPE and CONSISTENCY only — any domain
// passes. CANONICAL_HOST is the single source; APP_URL/API_URL/
// BETTER_AUTH_URL/TRUSTED_ORIGINS derive from it in env.ts, so
// if any of them is set explicitly it must agree with the
// canonical origin. REDIRECT_HOSTS entries must be valid
// hostnames, never the canonical host. Custom Domains are
// attached in the Cloudflare dashboard, not repo config; if
// routes ARE declared here they must name only configured hosts.
const hostnameRe =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const canonicalHost = String(config.vars?.CANONICAL_HOST ?? "")
  .trim()
  .toLowerCase();
if (!canonicalHost || canonicalHost.startsWith("replace_with") || canonicalHost.startsWith("replace-with")) {
  errors.push(
    "vars.CANONICAL_HOST is not configured (set it to the deployment's canonical hostname, e.g. app.example.com)."
  );
} else if (!hostnameRe.test(canonicalHost)) {
  errors.push(`vars.CANONICAL_HOST ('${canonicalHost}') is not a valid hostname.`);
} else if (canonicalHost === "localhost") {
  errors.push("vars.CANONICAL_HOST must not be localhost in production.");
}
const canonicalOrigin = canonicalHost ? `https://${canonicalHost}` : "";
const redirectHosts = String(config.vars?.REDIRECT_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
for (const host of redirectHosts) {
  if (!hostnameRe.test(host)) {
    errors.push(`vars.REDIRECT_HOSTS entry ('${host}') is not a valid hostname.`);
  }
  if (host === canonicalHost) {
    errors.push("vars.REDIRECT_HOSTS must not contain CANONICAL_HOST (redirect loop / trusted short host).");
  }
}
if (new Set(redirectHosts).size !== redirectHosts.length) {
  errors.push("vars.REDIRECT_HOSTS contains duplicates.");
}
for (const name of ["BETTER_AUTH_URL", "API_URL", "APP_URL"]) {
  const value = config.vars?.[name];
  if (value !== undefined && value !== canonicalOrigin) {
    errors.push(
      `${name} ('${value}') disagrees with the canonical origin (${canonicalOrigin}); remove it (it derives from CANONICAL_HOST) or make them agree.`
    );
  }
}
const trusted = config.vars?.TRUSTED_ORIGINS;
if (trusted !== undefined) {
  const origins = String(trusted).split(",").map((o) => o.trim()).filter(Boolean);
  for (const origin of origins) {
    let parsed = null;
    try { parsed = new URL(origin); } catch { /* below */ }
    if (!parsed || parsed.protocol !== "https:" || parsed.origin !== origin) {
      errors.push(`TRUSTED_ORIGINS entry ('${origin}') is not an https origin.`);
    }
    if (redirectHosts.includes(parsed?.hostname ?? "")) {
      errors.push(`TRUSTED_ORIGINS must never contain a redirect host ('${origin}').`);
    }
  }
  if (canonicalOrigin && !origins.includes(canonicalOrigin)) {
    errors.push("TRUSTED_ORIGINS must include the canonical origin (or be removed to derive it).");
  }
}
const routePatterns = (config.routes ?? [])
  .filter((r) => r && r.custom_domain === true)
  .map((r) => String(r.pattern).toLowerCase());
for (const pattern of routePatterns) {
  if (pattern !== canonicalHost && !redirectHosts.includes(pattern)) {
    errors.push(
      `Production routes declare Custom Domain '${pattern}' which is neither CANONICAL_HOST nor a REDIRECT_HOSTS entry — attach domains in the dashboard or align the config.`
    );
  }
}
// routes is inheritable: env.staging must override with [] or a
// staging deploy steals the production Custom Domains.
if (!Array.isArray(config.env?.staging?.routes) || config.env.staging.routes.length !== 0) {
  errors.push('env.staging.routes must be [] so staging deploys never inherit production Custom Domains.');
}
// triggers is inheritable too: staging must override the prod
// every-minute cron or both environments burn the shared account
// Hyperdrive daily query quota (91% of 100k, 2026-12-17).
const stagingCrons = config.env?.staging?.triggers?.crons;
if (!Array.isArray(stagingCrons) || stagingCrons.includes("* * * * *")) {
  errors.push('env.staging.triggers.crons must override the production every-minute cron (e.g. ["*/15 * * * *"]) — shared Hyperdrive quota.');
}
// Dashboard-set Worker secrets/vars must survive deploys:
// keep_vars is top-level only in the Wrangler schema (applies
// to all environments); nested env.*.keep_vars is invalid.
if (config.keep_vars !== true) {
  errors.push("keep_vars must be true (top-level) so wrangler deploy never wipes dashboard-set Worker variables/secrets.");
}
for (const [envName, envCfg] of Object.entries(config.env ?? {})) {
  if (envCfg && typeof envCfg === "object" && "keep_vars" in envCfg) {
    errors.push(`env.${envName}.keep_vars is invalid: keep_vars is top-level only and already covers every environment.`);
  }
}
const apiUrl = process.env.STACKMATE_API_URL ?? "";
if (!apiUrl) {
  errors.push("vars.STACKMATE_API_URL is not set (production environment variable).");
} else if (canonicalOrigin && apiUrl !== canonicalOrigin) {
  errors.push(
    `vars.STACKMATE_API_URL ('${apiUrl}') must equal the canonical origin (${canonicalOrigin}).`
  );
}
const backupBucket = process.env.BACKUP_R2_BUCKET ?? "";
if (!backupBucket) {
  errors.push("vars.BACKUP_R2_BUCKET is not set (pre-deploy backup target).");
} else if (backupBucket === "stackmate-private-assets") {
  errors.push("vars.BACKUP_R2_BUCKET must not be the staging bucket stackmate-private-assets.");
}

// Idle resource budget: fail deploy if cron config would burn the
// shared Hyperdrive daily quota idle (2026-12-17 incident).
for (const e of evaluateResourceBudget(config).errors) errors.push(e);

if (errors.length > 0) {
  console.error("Production config guard FAILED — production is not provisioned yet:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log("Production config guard passed: no placeholders, no cached Hyperdrive, same-origin assets, distinct R2/backup buckets, canonical/redirect host config consistent (any domain), staging routes isolated, keep_vars on.");
