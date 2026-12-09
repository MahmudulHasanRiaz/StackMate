/**
 * Fail-closed tests: in staging/production the API must NEVER silently serve
 * requests from an in-memory store when no database is configured.
 *
 * OD-11 (2026-11-28): Hyperdrive is OPTIONAL. resolveRuntimeConfig throws
 * "No database connection configured in staging/production: set the
 * HYPERDRIVE_NO_CACHE binding or a DATABASE_URL secret/var." ONLY when
 * NEITHER a HYPERDRIVE_NO_CACHE binding NOR a DATABASE_URL (Worker env
 * arg or process.env) is present. The Worker entrypoint
 * (apps/api/src/index.ts) lets that throw propagate before any store is
 * created, and createStackMateApp's fetch path resolves env before
 * resolving a store. A store-creation failure AFTER env resolution (e.g.
 * the factory cannot connect) answers with the standard JSON 500
 * envelope (STORE_UNAVAILABLE) instead of escaping as a bare Worker
 * exception — still fail-closed: nothing is served and there is no
 * in-memory fallback (2026-11-15, staging 1101 fix).
 *
 * TEST HYGIENE: the vitest runner sets process.env.DATABASE_URL, which
 * counts as a configured database under OD-11. A "no database
 * configured" case must therefore explicitly delete
 * process.env.DATABASE_URL (saved + restored in the test) or the
 * fallback is present and nothing throws.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { createStackMateApp } from "../src/app.ts";
import { resolveRuntimeConfig, type StackMateBindings } from "../src/env.ts";

const PRODUCTION_SECRETS = {
  BETTER_AUTH_SECRET: "production-better-auth-secret-at-least-32-chars",
  ENCRYPTION_KEY_V1: "production-aes-256-gcm-master-key-32-bytes!!",
  LICENSE_VERIFIER_SECRET: "production-license-verifier-secret",
  CHECKOUT_TOKEN_SECRET: "production-checkout-token-secret",
} as const;

/** Local test-database URL (never a real deployment target). */
const TEST_DB_URL = "postgresql://postgres:postgres@localhost:5432/stackmate_test";

/** Production env with every required secret EXCEPT any database
 * connection (no Hyperdrive binding, no DATABASE_URL).
 * A-09: resolveRuntimeConfig validates the RESOLVED APP_URL/API_URL/
 * BETTER_AUTH_URL/TRUSTED_ORIGINS before the database gate, and the
 * defaults are localhost — so the URLs must be set to non-localhost
 * values here, otherwise the test fails on the URL gate instead of the
 * database gate it is meant to exercise. */
function productionEnvWithoutDatabase(): Partial<StackMateBindings> {
  return {
    APP_ENV: "production",
    APP_URL: "https://api.example.com",
    API_URL: "https://api.example.com",
    BETTER_AUTH_URL: "https://api.example.com",
    TRUSTED_ORIGINS: "https://api.example.com",
    ...PRODUCTION_SECRETS,
  };
}

/**
 * Removes process.env.DATABASE_URL for the duration of a "no database
 * configured" case and restores it afterwards. Required because the
 * vitest runner sets process.env.DATABASE_URL, which OD-11 counts as
 * a configured database — without the delete, the fallback is present
 * and nothing throws. Returns a restore function; callers use
 * try/finally so a failing assertion cannot leak the deletion into
 * other tests in this file.
 */
function deleteProcessDatabaseUrl(): () => void {
  const saved = process.env.DATABASE_URL;
  const hadIt = Object.prototype.hasOwnProperty.call(process.env, "DATABASE_URL");
  delete process.env.DATABASE_URL;
  return () => {
    if (hadIt) process.env.DATABASE_URL = saved;
    else delete process.env.DATABASE_URL;
  };
}

describe("fail-closed without any database configured (production)", () => {
  it("index default export fetch fails closed with 500 + noindex, never serves", async () => {
    // Boss 2026-12-09 (never indexed): the entrypoint answers a
    // generic 500 carrying X-Robots-Tag instead of throwing a
    // bare platform error page. Still fail-closed: no data, no
    // in-memory fallback, no internals leaked.
    const restore = deleteProcessDatabaseUrl();
    try {
      const req = new Request("http://localhost:8787/api/v1/health");
      const res = await worker.fetch(req, productionEnvWithoutDatabase(), { waitUntil: () => {} });
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive");
      const body = await res.text();
      assert.doesNotMatch(body, /No database connection configured/);
    } finally {
      restore();
    }
  });

  it("index default export scheduled rejects with a no-database error", async () => {
    const restore = deleteProcessDatabaseUrl();
    try {
      await assert.rejects(
        () => worker.scheduled({}, productionEnvWithoutDatabase(), { waitUntil: () => {} }),
        /No database connection configured/
      );
    } finally {
      restore();
    }
  });

  it("createStackMateApp with a Hyperdrive-requiring factory answers JSON 500 STORE_UNAVAILABLE instead of falling back to memory", async () => {
    const app = createStackMateApp({
      storeFactory: async () => {
        // Simulates a factory that cannot build its store (e.g. its
        // Hyperdrive-backed DrizzleStore construction failed).
        throw new Error("HYPERDRIVE_NO_CACHE connection could not be established.");
      },
    });
    // A-10: /health and /ready answer BEFORE any store resolution, so
    // they can no longer prove fail-closed. Use a store-requiring
    // endpoint (/me) — the fetchHandler resolves the store before
    // routing, so the failing factory still answers 500
    // STORE_UNAVAILABLE here.
    const req = new Request("http://localhost:8787/api/v1/admin/me");
    // 2026-11-15: a store-creation failure no longer escapes as a bare
    // Worker exception (Cloudflare 1101, opaque to clients). fetchHandler
    // answers with the standard JSON error envelope instead — still
    // fail-closed (nothing is served, no in-memory fallback), only the
    // failure's shape changed from a throw to a retryable 500.
    const res = await app.fetch(req, {
      APP_ENV: "production",
      APP_URL: "https://api.example.com",
      API_URL: "https://api.example.com",
      BETTER_AUTH_URL: "https://api.example.com",
      TRUSTED_ORIGINS: "https://api.example.com",
      ...PRODUCTION_SECRETS,
      HYPERDRIVE_NO_CACHE: {
        connectionString: "postgresql://postgres:postgres@localhost:5432/stackmate",
      },
    });
    assert.equal(res.status, 500);
    const body = (await res.json()) as {
      error?: { code?: string; message?: string };
    };
    assert.equal(body.error?.code, "STORE_UNAVAILABLE");
    assert.match(body.error?.message ?? "", /temporarily unavailable/);
  });

  it("staging fails closed the same way as production", async () => {
    const restore = deleteProcessDatabaseUrl();
    try {
      const req = new Request("http://localhost:8787/api/v1/health");
      const res = await worker.fetch(
        req,
        {
          APP_ENV: "staging",
          APP_URL: "https://api.example.com",
          API_URL: "https://api.example.com",
          BETTER_AUTH_URL: "https://api.example.com",
          TRUSTED_ORIGINS: "https://api.example.com",
          ...PRODUCTION_SECRETS,
        },
        { waitUntil: () => {} }
      );
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow, noarchive");
    } finally {
      restore();
    }
  });

  it("production WITH a DATABASE_URL (rawEnv) does NOT throw at env resolution", async () => {
    // Only the rawEnv DATABASE_URL is present: process.env.DATABASE_URL
    // is deleted so the rawEnv value is provably the source that lets
    // boot proceed. /health answers before any store resolution, so a
    // 200 here proves env resolution passed (it would reject with the
    // no-database error otherwise); the direct resolveRuntimeConfig
    // assertion pins the resolved connection string itself.
    const restore = deleteProcessDatabaseUrl();
    try {
      const env = {
        ...productionEnvWithoutDatabase(),
        DATABASE_URL: TEST_DB_URL,
      };
      const resolved = resolveRuntimeConfig(env);
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, TEST_DB_URL);

      const req = new Request("http://localhost:8787/api/v1/health");
      const res = await worker.fetch(req, env, { waitUntil: () => {} });
      assert.equal(res.status, 200);
    } finally {
      restore();
    }
  });
});
