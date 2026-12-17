// Build-once release helpers (Boss 2026-12-18).
//
// One release artifact is built once from one main-branch commit:
// the minified Worker bundle + the admin SPA dist + a checksum
// manifest. Staging and production each upload a Cloudflare Worker
// VERSION from that same artifact (versions capture bindings, and
// staging/production are different Workers with different
// Hyperdrive/R2/secrets, so the version IDs necessarily differ —
// the code+assets bytes are identical, verified by checksum).
// Neither environment rebuilds or re-tests.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RELEASE_DIR = "release";
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out.sort();
}

export function writeManifest(releaseDir, gitSha, workerEntry) {
  const files = {};
  for (const rel of listFiles(releaseDir)) {
    if (rel === "manifest.json") continue;
    files[rel] = sha256File(path.join(releaseDir, rel));
  }
  const manifest = {
    git_sha: gitSha,
    worker_entry: workerEntry,
    files,
  };
  fs.writeFileSync(
    path.join(releaseDir, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  return manifest;
}

/** Fail closed unless artifact matches manifest + expected commit. */
export function verifyManifest(releaseDir, expectedSha) {
  const manifestPath = path.join(releaseDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Release artifact manifest missing: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (expectedSha && manifest.git_sha !== expectedSha) {
    throw new Error(
      `Release artifact was built from ${manifest.git_sha}, not ${expectedSha}. Refusing to deploy a different commit than the one checked out.`,
    );
  }
  const actual = listFiles(releaseDir).filter((f) => f !== "manifest.json");
  const listed = Object.keys(manifest.files).sort();
  if (JSON.stringify(actual) !== JSON.stringify(listed)) {
    throw new Error(
      "Release artifact file set differs from manifest (added/removed files). Refusing to deploy.",
    );
  }
  for (const rel of listed) {
    const hash = sha256File(path.join(releaseDir, rel));
    if (hash !== manifest.files[rel]) {
      throw new Error(`Release artifact checksum mismatch: ${rel}`);
    }
  }
  if (!manifest.files[manifest.worker_entry]) {
    throw new Error(`Worker entry ${manifest.worker_entry} not in manifest.`);
  }
  if (!fs.existsSync(path.join(releaseDir, "admin-dist", "index.html"))) {
    throw new Error("Release artifact admin-dist/index.html missing.");
  }
  return manifest;
}

export function parseVersionId(output) {
  const labelled = output.match(/Version ID:\s*([0-9a-f-]{36})/i);
  if (labelled && UUID_RE.test(labelled[1])) return labelled[1];
  const any = output.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  );
  return any ? any[0] : null;
}

/** First version_id found in `wrangler deployments list --json`. */
export function parseCurrentVersionId(jsonText) {
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const queue = [data];
  while (queue.length) {
    const node = queue.shift();
    if (Array.isArray(node)) queue.push(...node);
    else if (node && typeof node === "object") {
      if (typeof node.version_id === "string" && UUID_RE.test(node.version_id)) {
        return node.version_id;
      }
      queue.push(...Object.values(node));
    }
  }
  return null;
}

function hostOf(url) {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Plain Worker vars for one environment, sourced from the GitHub
 * environment (vars) with wrangler.jsonc as structural fallback.
 * Secrets are handled separately (collectWorkerSecrets).
 */
export function releaseVars(environment, env, wranglerText = "") {
  if (!["staging", "production"].includes(environment)) {
    throw new Error(`Unknown environment: ${environment}`);
  }
  const apiUrl =
    env.STACKMATE_API_URL || env.STACKMATE_STAGING_API_URL || "";
  const canonicalHost = env.CANONICAL_HOST || hostOf(apiUrl);
  if (!canonicalHost) {
    throw new Error(
      "CANONICAL_HOST / STACKMATE_API_URL GitHub environment variable is required (domain is config, never hardcoded).",
    );
  }
  let bucket = env.R2_BUCKET_NAME || env.BACKUP_R2_BUCKET || "";
  if (!bucket && wranglerText) {
    // Fallback: R2_BUCKET_NAME declared in wrangler.jsonc. For
    // staging take the env.staging occurrence (the last one).
    const matches = [...wranglerText.matchAll(/"R2_BUCKET_NAME":\s*"([^"]+)"/g)];
    if (matches.length) {
      bucket =
        environment === "staging"
          ? matches[matches.length - 1][1]
          : matches[0][1];
    }
  }
  if (!bucket) {
    throw new Error(
      "R2_BUCKET_NAME / BACKUP_R2_BUCKET GitHub environment variable is required.",
    );
  }
  const vars = {
    APP_ENV: environment,
    CANONICAL_HOST: canonicalHost,
    R2_BUCKET_NAME: bucket,
  };
  if (env.REDIRECT_HOSTS) vars.REDIRECT_HOSTS = env.REDIRECT_HOSTS;
  if (env.RELEASE_GIT_SHA) vars.RELEASE_GIT_SHA = env.RELEASE_GIT_SHA;
  return vars;
}

export function versionsUploadArgs({
  environment,
  entryPath,
  assetsDir,
  configPath,
  vars,
  secretsFile,
  gitSha,
}) {
  const args = [
    "--filter", "@stackmate/api", "exec", "wrangler",
    "versions", "upload", entryPath,
    "--no-bundle",
    "--config", configPath,
    "--assets", assetsDir,
    "--tag", `git-${gitSha.slice(0, 12)}`,
    "--message", `StackMate release ${gitSha} (${environment})`,
  ];
  if (environment === "staging") args.push("--env", "staging");
  for (const [key, value] of Object.entries(vars)) {
    args.push("--var", `${key}:${value}`);
  }
  if (secretsFile) args.push("--secrets-file", secretsFile);
  return args;
}

export function versionsDeployArgs({ environment, versionId, configPath }) {
  if (!UUID_RE.test(versionId ?? "")) {
    throw new Error(`Invalid Worker version ID: ${versionId}`);
  }
  const args = [
    "--filter", "@stackmate/api", "exec", "wrangler",
    "versions", "deploy", `${versionId}@100%`,
    "--yes",
    "--config", configPath,
    "--message", `Promote ${versionId} to 100% (${environment})`,
  ];
  if (environment === "staging") args.push("--env", "staging");
  return args;
}

export function rollbackArgs({ environment, versionId, configPath }) {
  if (!["staging", "production"].includes(environment)) {
    throw new Error(`Unknown environment: ${environment}`);
  }
  if (!UUID_RE.test(versionId ?? "")) {
    throw new Error(
      `Invalid Worker version ID: ${versionId}. Copy the exact previous_version_id from the release run summary.`,
    );
  }
  const args = [
    "--filter", "@stackmate/api", "exec", "wrangler",
    "rollback", versionId,
    "--config", configPath,
    "--message", `Rollback ${environment} to ${versionId}`,
  ];
  if (environment === "staging") args.push("--env", "staging");
  return args;
}
