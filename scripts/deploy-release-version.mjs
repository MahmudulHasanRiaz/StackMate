#!/usr/bin/env node
// Deploy the prebuilt release artifact to ONE environment as a new
// Cloudflare Worker version, then promote it to 100% traffic.
//
// Usage: node scripts/deploy-release-version.mjs --env staging|production
//
// No build, no tests here — the artifact was built and gated once
// (scripts/build-release.mjs). Plain vars come from the GitHub
// environment; secrets from the GitHub environment are uploaded
// WITH the version via a temp --secrets-file (0600, deleted after,
// values never printed), so code+vars+secrets land atomically in
// one version instead of a post-deploy secret sync creating
// another version.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RELEASE_DIR,
  parseCurrentVersionId,
  parseVersionId,
  releaseVars,
  verifyManifest,
  versionsDeployArgs,
  versionsUploadArgs,
} from "./release-lib.mjs";
import { collectWorkerSecrets } from "./sync-worker-secrets.mjs";

const ROOT = process.cwd();
const envArg = process.argv[process.argv.indexOf("--env") + 1];
if (!["staging", "production"].includes(envArg)) {
  console.error("Usage: deploy-release-version.mjs --env staging|production");
  process.exit(1);
}
const gitSha = process.env.GITHUB_SHA || "";
const releaseDir = path.join(ROOT, RELEASE_DIR);
const configPath = path.join(ROOT, "apps/api/wrangler.jsonc");

const manifest = verifyManifest(releaseDir, gitSha || undefined);
console.log(
  `Artifact verified: commit ${manifest.git_sha}, ${Object.keys(manifest.files).length} files, checksums OK.`,
);

function wrangler(args, { capture = false } = {}) {
  console.log(`\n$ pnpm ${args.join(" ")}`);
  const result = spawnSync("pnpm", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    env: process.env,
  });
  if (capture) {
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
  }
  return result;
}

// Record the version serving traffic BEFORE this deploy so the
// rollback target is exact, never guessed.
const listArgs = [
  "--filter", "@stackmate/api", "exec", "wrangler",
  "deployments", "list", "--json", "--config", configPath,
];
if (envArg === "staging") listArgs.push("--env", "staging");
const before = wrangler(listArgs, { capture: true });
const previousVersionId =
  before.status === 0 ? parseCurrentVersionId(before.stdout ?? "") : null;
console.log(
  previousVersionId
    ? `Currently deployed ${envArg} version (rollback target): ${previousVersionId}`
    : `WARNING: could not read current ${envArg} deployment version; rollback target not recorded.`,
);

const vars = releaseVars(
  envArg,
  { ...process.env, RELEASE_GIT_SHA: manifest.git_sha },
  fs.readFileSync(configPath, "utf8"),
);
console.log(`Worker vars from GitHub ${envArg} environment: ${Object.keys(vars).join(", ")}`);

const secrets = collectWorkerSecrets(process.env, {
  required: envArg === "production",
});
let secretsFile = null;
try {
  if (secrets) {
    secretsFile = path.join(
      process.env.RUNNER_TEMP || os.tmpdir(),
      `stackmate-${envArg}-secrets-${process.pid}.json`,
    );
    fs.writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
    console.log(
      `Worker secrets uploaded with version (names only): ${Object.keys(secrets).join(", ")}`,
    );
  } else {
    console.log(
      "No Worker secrets in GitHub staging environment — version inherits existing Worker secrets.",
    );
  }

  const upload = wrangler(
    versionsUploadArgs({
      environment: envArg,
      entryPath: path.join(releaseDir, manifest.worker_entry),
      assetsDir: path.join(releaseDir, "admin-dist"),
      configPath,
      vars,
      secretsFile,
      gitSha: manifest.git_sha,
    }),
    { capture: true },
  );
  if (upload.status !== 0) process.exit(upload.status ?? 1);
  const versionId = parseVersionId(
    `${upload.stdout ?? ""}\n${upload.stderr ?? ""}`,
  );
  if (!versionId) {
    console.error("Could not parse uploaded Worker version ID from wrangler output.");
    process.exit(1);
  }
  console.log(`Uploaded ${envArg} Worker version: ${versionId}`);

  const deploy = wrangler(
    versionsDeployArgs({ environment: envArg, versionId, configPath }),
  );
  if (deploy.status !== 0) process.exit(deploy.status ?? 1);

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version_id=${versionId}\nprevious_version_id=${previousVersionId ?? ""}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        `### ${envArg} release`,
        `- Commit: \`${manifest.git_sha}\``,
        `- Deployed version: \`${versionId}\``,
        `- Previous version (rollback target): \`${previousVersionId ?? "unknown"}\``,
        "",
      ].join("\n"),
    );
  }
  console.log(`\n${envArg} now serving version ${versionId} at 100%.`);
} finally {
  if (secretsFile) fs.rmSync(secretsFile, { force: true });
}
