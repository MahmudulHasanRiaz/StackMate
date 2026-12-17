#!/usr/bin/env node
// Build the ONE release artifact (build-once, Boss 2026-12-18).
//
// Runs exactly once per release, in the Release workflow's build
// job after the full gate set: admin SPA (vite) + minified Worker
// bundle (wrangler dry-run --outdir, uploads nothing) + checksum
// manifest. Staging/production deploy this artifact as-is; they
// never rebuild. Typecheck/tests are workflow gates before this.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { RELEASE_DIR, writeManifest } from "./release-lib.mjs";

const ROOT = process.cwd();
const gitSha =
  process.env.GITHUB_SHA ||
  spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(gitSha)) {
  console.error(`Cannot determine release commit SHA: ${gitSha}`);
  process.exit(1);
}

function run(command, args) {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", cwd: ROOT });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const releaseDir = path.join(ROOT, RELEASE_DIR);
fs.rmSync(releaseDir, { recursive: true, force: true });
fs.mkdirSync(path.join(releaseDir, "worker"), { recursive: true });

run("pnpm", ["--filter", "@stackmate/admin", "exec", "vite", "build"]);
const adminDist = path.join(ROOT, "apps/admin/dist");
if (!fs.existsSync(path.join(adminDist, "index.html"))) {
  console.error("Admin build did not produce apps/admin/dist/index.html");
  process.exit(1);
}
fs.cpSync(adminDist, path.join(releaseDir, "admin-dist"), {
  recursive: true,
});

run("pnpm", [
  "--filter", "@stackmate/api", "exec", "wrangler",
  "deploy", "--dry-run", "--minify",
  "--outdir", path.join(releaseDir, "worker"),
]);

const jsFiles = fs
  .readdirSync(path.join(releaseDir, "worker"))
  .filter((f) => f.endsWith(".js"));
if (jsFiles.length !== 1) {
  console.error(
    `Expected exactly one bundled Worker JS file, found: ${jsFiles.join(", ") || "none"}. ` +
      "A multi-chunk bundle cannot be uploaded with --no-bundle as one entry; fix the bundle first.",
  );
  process.exit(1);
}
const workerEntry = `worker/${jsFiles[0]}`;
const manifest = writeManifest(releaseDir, gitSha, workerEntry);
console.log(
  `\nRelease artifact built once: ${Object.keys(manifest.files).length} files, ` +
    `commit ${gitSha}, entry ${workerEntry}.`,
);
