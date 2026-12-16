// scripts/sync-worker-secrets.mjs: GitHub environment secrets are the
// source of truth for Worker secrets (Boss 2026-12-16); deploy
// workflows sync them via `wrangler secret bulk` stdin after deploy.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper, no type declarations
import * as syncModule from "../../../scripts/sync-worker-secrets.mjs";

const {
  WORKER_SECRET_NAMES,
  REQUIRED_WORKER_SECRET_NAMES,
  OPTIONAL_WORKER_SECRET_NAMES,
  collectWorkerSecrets,
  wranglerBulkArgs,
} = syncModule as {
  WORKER_SECRET_NAMES: string[];
  REQUIRED_WORKER_SECRET_NAMES: string[];
  OPTIONAL_WORKER_SECRET_NAMES: string[];
  collectWorkerSecrets: (
    env: Record<string, string | undefined>,
    options: { required: boolean },
  ) => Record<string, string> | null;
  wranglerBulkArgs: (environment: string) => string[];
};

const validEnv = () => ({
  ENCRYPTION_KEY_V1: Buffer.alloc(32, 7).toString("base64"),
  BETTER_AUTH_SECRET: "a".repeat(48),
  LICENSE_VERIFIER_SECRET: "b".repeat(48),
  CHECKOUT_TOKEN_SECRET: "c".repeat(48),
  SETUP_TOKEN: "d".repeat(48),
});

describe("collectWorkerSecrets", () => {
  it("production: returns all five when present and valid", () => {
    const secrets = collectWorkerSecrets(validEnv(), { required: true });
    expect(Object.keys(secrets ?? {}).sort()).toEqual([...WORKER_SECRET_NAMES].sort());
  });

  it("production: SETUP_TOKEN absent after bootstrap syncs the other four", () => {
    const env: Record<string, string | undefined> = validEnv();
    delete env.SETUP_TOKEN;
    const secrets = collectWorkerSecrets(env, { required: true });
    expect(Object.keys(secrets ?? {}).sort()).toEqual(
      [...REQUIRED_WORKER_SECRET_NAMES].sort(),
    );
    expect(secrets).not.toHaveProperty("SETUP_TOKEN");
  });

  it("production: empty-string SETUP_TOKEN (unset GitHub secret) is skipped", () => {
    const secrets = collectWorkerSecrets(
      { ...validEnv(), SETUP_TOKEN: "" },
      { required: true },
    );
    expect(secrets).not.toHaveProperty("SETUP_TOKEN");
    expect(Object.keys(secrets ?? {})).toHaveLength(4);
  });

  it("production: missing required secret throws naming only the missing names", () => {
    const env: Record<string, string | undefined> = validEnv();
    delete env.BETTER_AUTH_SECRET;
    delete env.SETUP_TOKEN;
    expect(() => collectWorkerSecrets(env, { required: true })).toThrow(
      /BETTER_AUTH_SECRET/,
    );
    expect(() => collectWorkerSecrets(env, { required: true })).not.toThrow(
      /SETUP_TOKEN/,
    );
  });

  it("production: present-but-invalid SETUP_TOKEN still throws", () => {
    expect(() =>
      collectWorkerSecrets({ ...validEnv(), SETUP_TOKEN: "short" }, { required: true }),
    ).toThrow(/SETUP_TOKEN/);
  });

  it("SETUP_TOKEN is the only optional secret; the other four are required", () => {
    expect(OPTIONAL_WORKER_SECRET_NAMES).toEqual(["SETUP_TOKEN"]);
    expect(REQUIRED_WORKER_SECRET_NAMES).toHaveLength(4);
    expect([...WORKER_SECRET_NAMES].sort()).toEqual(
      [...REQUIRED_WORKER_SECRET_NAMES, ...OPTIONAL_WORKER_SECRET_NAMES].sort(),
    );
  });

  it("rejects ENCRYPTION_KEY_V1 that is not base64 32 bytes", () => {
    const env = { ...validEnv(), ENCRYPTION_KEY_V1: Buffer.alloc(16).toString("base64") };
    expect(() => collectWorkerSecrets(env, { required: true })).toThrow(/ENCRYPTION_KEY_V1/);
  });

  it("rejects short non-encryption secrets", () => {
    const env = { ...validEnv(), BETTER_AUTH_SECRET: "short" };
    expect(() => collectWorkerSecrets(env, { required: true })).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("staging: none present returns null (skip), partial set throws", () => {
    expect(collectWorkerSecrets({}, { required: false })).toBeNull();
    expect(() =>
      collectWorkerSecrets({ SETUP_TOKEN: "d".repeat(48) }, { required: false }),
    ).toThrow(/Partial/);
  });

  it("staging: four required without SETUP_TOKEN syncs (post-bootstrap)", () => {
    const env: Record<string, string | undefined> = validEnv();
    delete env.SETUP_TOKEN;
    const secrets = collectWorkerSecrets(env, { required: false });
    expect(Object.keys(secrets ?? {}).sort()).toEqual(
      [...REQUIRED_WORKER_SECRET_NAMES].sort(),
    );
  });
});

describe("wranglerBulkArgs", () => {
  it("targets staging env only for staging", () => {
    expect(wranglerBulkArgs("staging")).toContain("--env");
    expect(wranglerBulkArgs("production")).not.toContain("--env");
    expect(wranglerBulkArgs("production")).toContain("bulk");
  });
});
