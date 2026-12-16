#!/usr/bin/env node
/**
 * Migration / pre-deploy-backup database URL guard.
 *
 * Accepted (session-mode, advisory-lock safe, port 5432):
 *   - Supabase direct host:        db.<project-ref>.supabase.co:5432
 *   - Supabase SESSION pooler:     <region>.pooler.supabase.com:5432
 *     (Supavisor session mode; IPv4 — required from GitHub Actions
 *     runners, which have no IPv6, while the direct host is
 *     IPv6-only. Deploy Staging run 48060749047, 2026-12-08,
 *     failed ENETUNREACH on the direct host for exactly this.)
 *   - Any other host (localhost / future self-hosted Postgres),
 *     unless `requireSupabase` is set (deploy workflows).
 *
 * Always rejected:
 *   - Neon (`*.neon.tech`) — dropped by the owner 2026-12-08.
 *   - Supabase transaction pooler (port 6543) — breaks advisory
 *     locks / session state migrations rely on.
 *   - Hyperdrive URLs — transaction pooling, same problem.
 *
 * The connection string is never printed; errors name only the
 * rule that fired.
 *
 * CLI (used by the deploy workflows):
 *   GUARD_URL=<secret> GUARD_LABEL=<secret-name> \
 *     node scripts/migration-url-guard.mjs --require-supabase
 */
import { pathToFileURL } from "node:url";

const DIRECT_HOST = /^db\.([a-z0-9-]+)\.supabase\.co$/i;
const SESSION_POOLER_HOST = /^[a-z0-9-]+\.pooler\.supabase\.com$/i;

/**
 * Project ref encoded in a Supabase URL, or null. Direct host:
 * db.<ref>.supabase.co. Session pooler: username postgres.<ref>.
 * The ref is an identifier, not a secret — safe to log/compare.
 */
export function supabaseRefOf(connectionString) {
  try {
    const url = new URL(connectionString);
    const direct = url.hostname.match(DIRECT_HOST);
    if (direct) return direct[1].toLowerCase();
    if (SESSION_POOLER_HOST.test(url.hostname)) {
      const user = decodeURIComponent(url.username);
      const m = user.match(/^postgres\.([a-z0-9-]+)$/i);
      if (m) return m[1].toLowerCase();
    }
  } catch { /* unparseable: caller reports */ }
  return null;
}

/**
 * @param {string | undefined | null} connectionString
 * @param {{ requireSupabase?: boolean, label?: string, expectedRef?: string }} [options]
 * @returns {string | null} error message, or null when acceptable
 */
export function checkMigrationUrl(connectionString, options = {}) {
  const label = options.label ?? "migration connection string";
  if (!connectionString) {
    return (
      `ERROR: ${label} is not set. Add the Supabase session-mode ` +
      "connection string (direct db.<ref>.supabase.co:5432, or the " +
      "session pooler *.pooler.supabase.com:5432 — IPv4, use this " +
      "from CI) to the environment secrets."
    );
  }
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    return `ERROR: ${label} is not a parseable connection URL. Refusing to continue.`;
  }
  const host = url.hostname.toLowerCase();
  const port = url.port === "" ? "5432" : url.port;
  if (host === "neon.tech" || host.endsWith(".neon.tech")) {
    return (
      `ERROR: ${label} points at Neon, which was dropped 2026-12-08. ` +
      "Use the Supabase session-mode connection string (direct " +
      "db.<ref>.supabase.co:5432, or session pooler " +
      "*.pooler.supabase.com:5432 for IPv4/CI)."
    );
  }
  if (host.includes("hyperdrive")) {
    return (
      `ERROR: ${label} looks like a Hyperdrive URL. Migrations must ` +
      "use the Supabase session-mode connection string, never Hyperdrive."
    );
  }
  if (port === "6543") {
    return (
      `ERROR: ${label} uses the Supabase transaction pooler (port 6543). ` +
      "Migrations need session mode for advisory locks: direct " +
      "db.<ref>.supabase.co:5432 or session pooler " +
      "*.pooler.supabase.com:5432 (IPv4, for CI)."
    );
  }
  if (options.requireSupabase) {
    const isDirect = DIRECT_HOST.test(host);
    const isSessionPooler = SESSION_POOLER_HOST.test(host);
    if ((!isDirect && !isSessionPooler) || port !== "5432") {
      return (
        `ERROR: ${label} is not a Supabase session-mode connection ` +
        "string. Expected direct db.<ref>.supabase.co:5432 or session " +
        "pooler *.pooler.supabase.com:5432 (IPv4 — required from " +
        "GitHub Actions, which has no IPv6; the direct host is " +
        "IPv6-only). Refusing to migrate an unknown database."
      );
    }
  }
  // Target-identity guard (2026-12-16 prod incident): a valid
  // Supabase URL for the WRONG project (e.g. staging secret copied
  // into production) passed every shape check, migrations reported
  // "already applied" against the mature staging DB, and the fresh
  // prod DB behind Hyperdrive had no tables. When the workflow
  // declares the expected project ref, the URL must encode exactly
  // that ref. Only refs are named — never the secret value.
  const expectedRef = (options.expectedRef || "").trim().toLowerCase();
  if (expectedRef) {
    const actualRef = supabaseRefOf(connectionString);
    if (actualRef !== expectedRef) {
      return (
        `ERROR: ${label} targets Supabase project ref ` +
        `${actualRef ?? "(none encoded)"}, but this environment ` +
        `expects ref ${expectedRef}. Refusing to back up/migrate ` +
        "the wrong database. Fix the secret to the session-pooler " +
        `string of project ${expectedRef} (username ` +
        `postgres.${expectedRef}).`
      );
    }
  }
  return null;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const error = checkMigrationUrl(process.env.GUARD_URL, {
    requireSupabase: process.argv.includes("--require-supabase"),
    label: process.env.GUARD_LABEL || "migration connection string",
    expectedRef: process.env.GUARD_EXPECTED_REF || process.env.EXPECTED_SUPABASE_REF,
  });
  if (error) {
    console.error(error);
    process.exit(1);
  }
  const ref = supabaseRefOf(process.env.GUARD_URL);
  console.log(
    `${process.env.GUARD_LABEL || "Migration URL"} is set, is a ` +
      "session-mode URL, is not a Hyperdrive/Neon/" +
      `transaction-pooler URL, and targets Supabase project ref ${ref ?? "(unknown)"}.`
  );
}
