// scripts/sync-worker-secrets.mjs: GitHub environment secrets are the
// source of truth for Worker secrets (Boss 2026-12-16); deploy
// workflows sync them via `wrangler secret bulk` stdin after deploy.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper, no type declarations
import * as syncModule from "../../../scripts/sync-worker-secrets.mjs";

const { WORKER_SECRET_NAMES, collectWorkerSecrets, wranglerBulkArgs } = syncModule as {
  WORKER_SECRET_NAMES: string[];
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

  it("production: missing secret throws naming only the missing names", () => {
    const env: Record<string, string | undefined> = validEnv();
    delete env.SETUP_TOKEN;
    expect(() => collectWorkerSecrets(env, { required: true })).toThrow(/SETUP_TOKEN/);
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
});

describe("wranglerBulkArgs", () => {
  it("targets staging env only for staging", () => {
    expect(wranglerBulkArgs("staging")).toContain("--env");
    expect(wranglerBulkArgs("production")).not.toContain("--env");
    expect(wranglerBulkArgs("production")).toContain("bulk");
  });
});
