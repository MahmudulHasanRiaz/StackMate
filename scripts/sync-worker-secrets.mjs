// Sync Worker secrets from GitHub environment secrets to Cloudflare.
//
// Boss decision 2026-12-16: Worker secrets live in the GitHub
// environment (production/staging), NOT typed into the Cloudflare
// dashboard — dashboard entries can be wiped by a deploy. The
// release workflow uploads them WITH the Worker version via a temp
// --secrets-file (scripts/deploy-release-version.mjs); this module
// is the shared collect/validate logic. Values are never printed,
// logged, or written to a file; only secret NAMES are reported.
// GitHub masks registered secret values in workflow logs.
//
// BETTER_AUTH_URL / TRUSTED_ORIGINS are deliberately NOT synced:
// they derive from CANONICAL_HOST in env.ts (no hardcoded domain).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REQUIRED_WORKER_SECRET_NAMES = [
  "ENCRYPTION_KEY_V1",
  "BETTER_AUTH_SECRET",
  "LICENSE_VERIFIER_SECRET",
  "CHECKOUT_TOKEN_SECRET",
];

// SETUP_TOKEN is bootstrap-only: once the first admin exists it is
// removed from the GitHub environment AND the Worker (Boss
// 2026-12-16), so deploys after bootstrap must not require it.
// It is synced only when present (e.g. re-bootstrap); a
// present-but-invalid value still throws like any other secret.
export const OPTIONAL_WORKER_SECRET_NAMES = ["SETUP_TOKEN"];

export const WORKER_SECRET_NAMES = [
  ...REQUIRED_WORKER_SECRET_NAMES,
  ...OPTIONAL_WORKER_SECRET_NAMES,
];

/**
 * Collect + validate secrets from an env-like object.
 * required=true (production): every REQUIRED name must be present
 * and valid, otherwise throw listing only the missing/invalid
 * NAMES. Optional names (SETUP_TOKEN) sync only when present.
 * required=false (staging): if none are present, return null
 * (skip); if any are present, all REQUIRED names must be present
 * (optional may be absent). A present-but-invalid value always
 * throws — a half-configured sync must never silently ship.
 */
export function collectWorkerSecrets(env, { required }) {
  const present = {};
  const missing = []; // required names only; optional absence is fine
  const invalid = [];
  for (const name of WORKER_SECRET_NAMES) {
    const value = env[name];
    if (value === undefined || value === "") {
      if (REQUIRED_WORKER_SECRET_NAMES.includes(name)) missing.push(name);
      continue;
    }
    if (name === "ENCRYPTION_KEY_V1") {
      // Must decode to exactly 32 bytes (AES-256).
      let bytes = 0;
      try {
        bytes = Buffer.from(value, "base64").length;
      } catch {
        bytes = 0;
      }
      if (bytes !== 32) invalid.push(name);
    } else if (value.length < 32) {
      invalid.push(name);
    }
    present[name] = value;
  }
  if (invalid.length > 0) {
    throw new Error(
      `Worker secret(s) present but invalid (ENCRYPTION_KEY_V1 must be base64 32 bytes, others >=32 chars): ${invalid.join(", ")}`,
    );
  }
  if (required && missing.length > 0) {
    throw new Error(
      `Missing required GitHub environment secret(s): ${missing.join(", ")}. Add them in GitHub Settings -> Environments; values are never read from the Cloudflare dashboard.`,
    );
  }
  if (!required && Object.keys(present).length === 0) return null;
  if (!required && missing.length > 0) {
    throw new Error(
      `Partial Worker secret set in GitHub environment; missing: ${missing.join(", ")}. Set all ${REQUIRED_WORKER_SECRET_NAMES.length} required secrets (SETUP_TOKEN optional) or none.`,
    );
  }
  return present;
}

export function wranglerBulkArgs(environment) {
  const args = ["--filter", "@stackmate/api", "exec", "wrangler", "secret", "bulk"];
  if (environment === "staging") args.push("--env", "staging");
  return args;
}

async function main() {
  const argv = process.argv.slice(2);
  const environment = argv.includes("--staging") ? "staging" : "production";
  const required = environment === "production";
  const secrets = collectWorkerSecrets(process.env, { required });
  if (secrets === null) {
    console.log(
      "No Worker secrets in GitHub staging environment — skipping secret sync (dashboard values kept via keep_vars).",
    );
    return;
  }
  const names = Object.keys(secrets);
  const skippedOptional = OPTIONAL_WORKER_SECRET_NAMES.filter((n) => !(n in secrets));
  if (skippedOptional.length > 0) {
    console.log(
      `Optional Worker secret(s) absent, skipping (expected after first-admin bootstrap): ${skippedOptional.join(", ")}`,
    );
  }
  console.log(`Syncing ${names.length} Worker secret(s) to ${environment}: ${names.join(", ")}`);
  const child = spawn("pnpm", wranglerBulkArgs(environment), {
    stdio: ["pipe", "inherit", "inherit"],
    env: process.env,
  });
  child.stdin.end(JSON.stringify(secrets));
  const code = await new Promise((resolve) => child.on("close", resolve));
  if (code !== 0) {
    console.error(`wrangler secret bulk failed (exit ${code}); secret values were not printed.`);
    process.exit(code ?? 1);
  }
  console.log(`Worker secrets synced to ${environment} (names only above; values never printed).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
