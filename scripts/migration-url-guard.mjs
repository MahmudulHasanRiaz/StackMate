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

const DIRECT_HOST = /^db\.[a-z0-9-]+\.supabase\.co$/i;
const SESSION_POOLER_HOST = /^[a-z0-9-]+\.pooler\.supabase\.com$/i;

/**
 * @param {string | undefined | null} connectionString
 * @param {{ requireSupabase?: boolean, label?: string }} [options]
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
  return null;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const error = checkMigrationUrl(process.env.GUARD_URL, {
    requireSupabase: process.argv.includes("--require-supabase"),
    label: process.env.GUARD_LABEL || "migration connection string",
  });
  if (error) {
    console.error(error);
    process.exit(1);
  }
  console.log(
    `${process.env.GUARD_LABEL || "Migration URL"} is set, is a ` +
      "session-mode URL, and is not a Hyperdrive/Neon/" +
      "transaction-pooler URL."
  );
}
