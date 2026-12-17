// Build-once release (Boss 2026-12-18): one artifact, staging then
// production promote, no rebuild. Guards the manifest/checksum,
// per-environment vars, version upload/deploy/rollback args, and
// that the workflows cannot regress to double-build deploys.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper, no type declarations
import * as release from "../../../scripts/release-lib.mjs";

const {
  parseCurrentVersionId,
  parseVersionId,
  releaseVars,
  rollbackArgs,
  verifyManifest,
  versionsDeployArgs,
  versionsUploadArgs,
  writeManifest,
} = release as any;

const SHA = "3976b67784fc621752b06ed3a130ea573f539843";
const VERSION = "123e4567-e89b-12d3-a456-426614174000";

function makeArtifact() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sm-release-"));
  fs.mkdirSync(path.join(dir, "worker"), { recursive: true });
  fs.mkdirSync(path.join(dir, "admin-dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "worker/index.js"), "export default {}");
  fs.writeFileSync(path.join(dir, "admin-dist/index.html"), "<html></html>");
  writeManifest(dir, SHA, "worker/index.js");
  return dir;
}

describe("release artifact manifest", () => {
  it("verifies a clean artifact for the expected commit", () => {
    const dir = makeArtifact();
    const manifest = verifyManifest(dir, SHA) as { git_sha: string };
    expect(manifest.git_sha).toBe(SHA);
  });

  it("refuses a different commit, tampered bytes, and extra files", () => {
    const dir = makeArtifact();
    expect(() => verifyManifest(dir, "0".repeat(40))).toThrow(/not/);
    fs.writeFileSync(path.join(dir, "worker/index.js"), "tampered");
    expect(() => verifyManifest(dir, SHA)).toThrow(/checksum/);
    const dir2 = makeArtifact();
    fs.writeFileSync(path.join(dir2, "extra.txt"), "x");
    expect(() => verifyManifest(dir2, SHA)).toThrow(/file set/);
  });
});

describe("per-environment vars from GitHub environment", () => {
  it("derives canonical host from API URL var, bucket from backup var", () => {
    expect(
      releaseVars("production", {
        STACKMATE_API_URL: "https://sm.example.com",
        BACKUP_R2_BUCKET: "prod-bucket",
      }),
    ).toEqual({
      APP_ENV: "production",
      CANONICAL_HOST: "sm.example.com",
      R2_BUCKET_NAME: "prod-bucket",
    });
    expect(
      releaseVars("staging", {
        STACKMATE_API_URL: "https://staging.example.workers.dev",
        R2_BUCKET_NAME: "staging-bucket",
      }),
    ).toMatchObject({ APP_ENV: "staging", R2_BUCKET_NAME: "staging-bucket" });
  });

  it("fails closed without host or bucket config", () => {
    expect(() => releaseVars("production", {})).toThrow(/CANONICAL_HOST/);
    expect(() =>
      releaseVars("production", { STACKMATE_API_URL: "https://x.dev" }),
    ).toThrow(/R2_BUCKET_NAME/);
  });
});

describe("wrangler version args", () => {
  const upload = (environment: string) =>
    versionsUploadArgs({
      environment,
      entryPath: "/r/worker/index.js",
      assetsDir: "/r/admin-dist",
      configPath: "/repo/apps/api/wrangler.jsonc",
      vars: { APP_ENV: environment },
      secretsFile: "/tmp/secrets.json",
      gitSha: SHA,
    }) as string[];

  it("uploads prebuilt bundle no-bundle with assets, vars, secrets file", () => {
    const args = upload("production");
    expect(args).toContain("--no-bundle");
    expect(args).toContain("--secrets-file");
    expect(args).toContain("APP_ENV:production");
    expect(args).not.toContain("--env");
    expect(upload("staging")).toContain("--env");
  });

  it("promotes exact version to 100% and validates rollback target", () => {
    expect(
      versionsDeployArgs({
        environment: "staging",
        versionId: VERSION,
        configPath: "c",
      }),
    ).toContain(`${VERSION}@100%`);
    expect(
      rollbackArgs({ environment: "production", versionId: VERSION, configPath: "c" }),
    ).toContain(VERSION);
    expect(() =>
      rollbackArgs({ environment: "production", versionId: "latest", configPath: "c" }),
    ).toThrow(/Invalid/);
  });

  it("parses version IDs from wrangler output and deployments JSON", () => {
    expect(parseVersionId(`Version ID: ${VERSION}`)).toBe(VERSION);
    expect(
      parseCurrentVersionId(
        JSON.stringify([{ versions: [{ version_id: VERSION, percentage: 100 }] }]),
      ),
    ).toBe(VERSION);
    expect(parseCurrentVersionId("not json")).toBeNull();
  });
});

describe("workflows stay build-once", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
  const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

  it("release builds once; staging/production never rebuild or retest", () => {
    const yml = read(".github/workflows/release.yml");
    expect(yml.match(/build-release\.mjs/g)).toHaveLength(1);
    expect(yml.match(/deploy-release-version\.mjs/g)).toHaveLength(2);
    expect(yml).not.toMatch(/wrangler deploy/);
    const stagingOnward = yml.slice(yml.indexOf("\n  staging:"));
    expect(stagingOnward).not.toMatch(/pnpm (run )?(build|test|typecheck)/);
    expect(yml).toContain("environment: staging");
    expect(yml).toContain("environment: production");
  });

  it("old double-build deploy workflows are gone; rollback is exact-version", () => {
    expect(fs.existsSync(path.join(root, ".github/workflows/deploy-staging.yml"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".github/workflows/deploy-production.yml"))).toBe(false);
    const rollback = read(".github/workflows/rollback.yml");
    expect(rollback).toContain("rollback-worker.mjs");
    expect(rollback).toContain("inputs.version_id");
  });
});
