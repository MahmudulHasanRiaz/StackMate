/**
 * OD-11 — Hyperdrive is OPTIONAL: plain Postgres DATABASE_URL fallback
 * (user decision 2026-11-28, for Cloudflare-free Docker/VPS deploys).
 *
 * Contract under test (agreed with the runtime change in
 * apps/api/src/env.ts — resolveRuntimeConfig):
 *  1. Resolution order: a HYPERDRIVE_NO_CACHE binding, when present,
 *     ALWAYS wins over DATABASE_URL; else rawEnv.DATABASE_URL; else
 *     process.env.DATABASE_URL; else the bare-local default
 *     postgresql://postgres:postgres@localhost:5432/stackmate.
 *  2. In staging/production boot throws ONLY when NEITHER a binding
 *     NOR a DATABASE_URL (from either source) is present, with exactly:
 *     "No database connection configured in staging/production: set
 *     the HYPERDRIVE_NO_CACHE binding or a DATABASE_URL secret/var."
 *     (The no-database throw itself is covered in fail-closed.test.ts.)
 *  3. The resolved env.HYPERDRIVE_NO_CACHE.connectionString is the
 *     single source every call site reads — the fallback is the same
 *     code path local tests already exercise (no separate
 *     DATABASE_URL code path exists).
 *  4. Cached path degrades without CACHED: with no Hyperdrive at all,
 *     the public catalog still returns data via the uncached path —
 *     getCachedReadClient throws per OD-04 and the route falls back
 *     explicitly without counting the read as cached. (The
 *     with-a-real-CACHED-binding cases live in
 *     od04-cached-catalog.test.ts and are NOT duplicated here.)
 *
 * TEST HYGIENE: the vitest runner sets process.env.DATABASE_URL, so
 * any case that must prove a value came from rawEnv (or from nothing)
 * saves + restores process.env.DATABASE_URL around the assertion
 * (try/finally — a failing assertion must not leak the mutation into
 * other tests in this file).
 *
 * The boot proof in (b) uses the shared stackmate_test database (the
 * local test DB the vitest command sets DATABASE_URL to) and runs a
 * real full-load store + a real Worker fetch against it. The catalog
 * proof in (c) uses its own scratch database (stackmate_test_od11)
 * via setupTestDb, dropped afterwards — the shared stackmate_test
 * database is never seeded or mutated by it.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import {
  DATABASE_URL,
  setupTestDb,
  seedProduct,
  seedSite,
} from "./customer-order-helpers.ts";
import worker, { createRequestStore } from "../src/index.ts";
import { resolveRuntimeConfig, type StackMateBindings } from "../src/env.ts";
import { createRequestHyperdriveSession } from "../src/platform/db/hyperdrive.ts";
import { DrizzleStore } from "../src/platform/db/drizzle-store.ts";
import type { StackMateDataStore } from "../src/platform/db/store.ts";
import { drainConnectionCache } from "../src/platform/db/connection-cache.ts";
import { onErrorHandler } from "../src/middleware/error-handler.ts";
import { registerPublicRoutes } from "../src/routes/public/index.ts";
import type { AppEnv } from "../src/types/context.ts";

const PRODUCTION_SECRETS = {
  BETTER_AUTH_SECRET: "production-better-auth-secret-at-least-32-chars",
  ENCRYPTION_KEY_V1: "production-aes-256-gcm-master-key-32-bytes!!",
  LICENSE_VERIFIER_SECRET: "production-license-verifier-secret",
  CHECKOUT_TOKEN_SECRET: "production-checkout-token-secret",
} as const;

/** The local test DB the vitest command points DATABASE_URL at. */
const TEST_DB_URL =
  DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/stackmate_test";

/** Bare-local default (env.ts fallback when nothing is configured). */
const DEFAULT_LOCAL_URL = "postgresql://postgres:postgres@localhost:5432/stackmate";

/** Distinct fake URLs used ONLY to prove which source a resolved
 * connection string came from — env resolution never connects, so
 * these never touch a database. */
const BINDING_URL = "postgresql://postgres:postgres@127.0.0.1:5432/binding_db";
const RAWENV_URL = "postgresql://postgres:postgres@127.0.0.1:5432/rawenv_db";
const PROCESSENV_URL = "postgresql://postgres:postgres@127.0.0.1:5432/processenv_db";

/**
 * Set process.env.DATABASE_URL to `value` (or delete it when
 * `undefined`) and return a restore function. Callers use try/finally
 * so a failing assertion cannot leak the mutation.
 */
function setProcessDatabaseUrl(value: string | undefined): () => void {
  const hadIt = Object.prototype.hasOwnProperty.call(process.env, "DATABASE_URL");
  const saved = process.env.DATABASE_URL;
  if (value === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = value;
  return () => {
    if (hadIt) process.env.DATABASE_URL = saved;
    else delete process.env.DATABASE_URL;
  };
}

/** Staging env with every required secret + non-localhost URLs and
 * NO database connection of any kind. (A-09: the URL vars must be
 * non-localhost here or the URL gate throws before the database
 * gate/resolution under test.) */
function stagingEnvBase(): Partial<StackMateBindings> {
  return {
    APP_ENV: "staging",
    APP_URL: "https://api.example.com",
    API_URL: "https://api.example.com",
    BETTER_AUTH_URL: "https://api.example.com",
    TRUSTED_ORIGINS: "https://api.example.com",
    ...PRODUCTION_SECRETS,
  };
}

describe("OD-11 (a) — Hyperdrive binding present always wins over DATABASE_URL", () => {
  it("staging: binding wins over rawEnv AND process.env DATABASE_URL", () => {
    const restore = setProcessDatabaseUrl(PROCESSENV_URL);
    try {
      const resolved = resolveRuntimeConfig({
        ...stagingEnvBase(),
        HYPERDRIVE_NO_CACHE: { connectionString: BINDING_URL },
        DATABASE_URL: RAWENV_URL,
      });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, BINDING_URL);
    } finally {
      restore();
    }
  });

  it("staging: binding wins when only process.env DATABASE_URL is also set", () => {
    const restore = setProcessDatabaseUrl(PROCESSENV_URL);
    try {
      const resolved = resolveRuntimeConfig({
        ...stagingEnvBase(),
        HYPERDRIVE_NO_CACHE: { connectionString: BINDING_URL },
      });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, BINDING_URL);
    } finally {
      restore();
    }
  });
});

describe("OD-11 (b) — Hyperdrive absent: DATABASE_URL is used", () => {
  it("staging: rawEnv DATABASE_URL resolves (and beats process.env DATABASE_URL)", () => {
    const restore = setProcessDatabaseUrl(PROCESSENV_URL);
    try {
      const resolved = resolveRuntimeConfig({
        ...stagingEnvBase(),
        DATABASE_URL: RAWENV_URL,
      });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, RAWENV_URL);
    } finally {
      restore();
    }
  });

  it("staging: process.env DATABASE_URL resolves when rawEnv has none", () => {
    const restore = setProcessDatabaseUrl(PROCESSENV_URL);
    try {
      const resolved = resolveRuntimeConfig(stagingEnvBase());
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, PROCESSENV_URL);
    } finally {
      restore();
    }
  });

  it.skipIf(!DATABASE_URL)("staging: the app boots and answers on the DATABASE_URL fallback (real DB)", async () => {
    // No Hyperdrive binding anywhere; the ONLY database source is the
    // rawEnv DATABASE_URL pointing at the local test DB. process.env
    // is deleted so the fallback provably comes from rawEnv.
    // ENCRYPTION_KEY_V1 MUST be the local-dev default below: the
    // shared stackmate_test DB already holds a signing key encrypted
    // with it (booted by an earlier local run — verified by probe
    // 2026-11-28: the local-dev default decrypts it, the staging
    // fixture key and the hex64 fixture key do not). A full-store
    // boot with any other master secret fails closed in
    // resolveSigningKey with an undecryptable-key error, which would
    // prove nothing about the DATABASE_URL fallback. The value is
    // env.ts's public dev fallback, not a real secret.
    const restore = setProcessDatabaseUrl(undefined);
    try {
      const rawEnv = {
        ...stagingEnvBase(),
        ENCRYPTION_KEY_V1: "local-dev-aes-256-gcm-master-key-32-bytes-seed!!",
        DATABASE_URL: TEST_DB_URL,
      };
      const resolved = resolveRuntimeConfig(rawEnv);
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, TEST_DB_URL);

      // (1) A store-requiring path connects on the fallback: a full
      // store builds and a targeted read round-trips against the DB.
      const store = await createRequestStore(resolved);
      try {
        assert.equal(await store.findIntegratedSiteByKey("no-such-site"), null);
      } finally {
        // StackMateDataStore declares no close/dispose; the runtime
        // type is DrizzleStore — same dispose-cast the app's own
        // closeRequestStore uses (apps/api/src/app.ts).
        await (store as unknown as { dispose(): Promise<void> }).dispose();
      }

      // (2) The Worker entrypoint answers instead of throwing at env
      // resolution: /api/v1/admin/me is a full-load store-requiring
      // route (not in the targeted allowlist), and with no session
      // it answers 401 — a rejection here would mean env resolution
      // (or store creation) failed, and a 500 STORE_UNAVAILABLE
      // would mean the store could not be built on the fallback.
      const res = await worker.fetch(
        new Request("http://localhost:8787/api/v1/admin/me"),
        rawEnv,
        { waitUntil: () => {} }
      );
      assert.equal(res.status, 401);
    } finally {
      restore();
    }
  }, 60_000);
});

describe.skipIf(!DATABASE_URL)("OD-11 (c) — no Hyperdrive at all: public catalog degrades to uncached", () => {
  let seedStore: DrizzleStore;
  let targeted: DrizzleStore;
  let cleanup: () => Promise<void>;
  let dbUrl: string;
  let siteKey = "";
  let productSlug = "od11-product";

  beforeAll(async () => {
    const setup = await setupTestDb("stackmate_test_od11");
    seedStore = setup.store;
    cleanup = setup.cleanup;
    const url = new URL(DATABASE_URL!);
    url.pathname = "/stackmate_test_od11";
    dbUrl = url.toString();

    await seedStore.withTransaction((state) => {
      const product = seedProduct(state, {
        code: "OD11PROD",
        slug: "od11-product",
        name: "OD11 Product",
        status: "active",
      });
      productSlug = product.slug;
      const site = seedSite(state);
      site.product_ids = [product.id];
      siteKey = site.site_key;
    });

    targeted = await DrizzleStore.createTargeted({ connectionString: dbUrl });
  }, 120_000);

  afterAll(async () => {
    try {
      await targeted.close();
    } catch {}
    try {
      await seedStore.close();
    } catch {}
    // End parked clients before cleanup drops the scratch database —
    // a parked backend would block DROP DATABASE.
    drainConnectionCache();
    await cleanup?.();
  });

  it("env resolved from DATABASE_URL only aliases CACHED to NO_CACHE", () => {
    const resolved = resolveRuntimeConfig({ APP_ENV: "test", DATABASE_URL: dbUrl });
    assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, dbUrl);
    // No Hyperdrive binding exists, so env.ts fills CACHED with the
    // same string — the alias getCachedReadClient recognises as "no
    // real cached binding" (OD-04).
    assert.equal(resolved.HYPERDRIVE_CACHED?.connectionString, dbUrl);
  });

  it("getCachedReadClient throws with no Hyperdrive at all (OD-04)", () => {
    const env = resolveRuntimeConfig({ APP_ENV: "test", DATABASE_URL: dbUrl });
    const session = createRequestHyperdriveSession(env);
    assert.throws(
      () => session.getCachedReadClient(),
      /HYPERDRIVE_CACHED is not a real cached binding/
    );
  });

  it("store-level: catalog via the aliased cached string returns data, counted uncached", async () => {
    const env = resolveRuntimeConfig({ APP_ENV: "test", DATABASE_URL: dbUrl });
    const before = { ...targeted.queryMetrics };
    const catalog = await targeted.loadPublicCatalog({
      cachedConnectionString: env.HYPERDRIVE_CACHED?.connectionString,
    });
    assert.equal(catalog.products.length, 1);
    assert.equal(catalog.products[0]?.slug, "od11-product");
    // The fallback is explicit and honest: the read is NOT counted
    // as cached (OD-04 / B-11).
    assert.equal(targeted.queryMetrics.cachedQueries, before.cachedQueries);
    assert.equal(targeted.queryMetrics.uncachedQueries, before.uncachedQueries + 1);
  });

  it("HTTP: public catalog route returns data with no Hyperdrive; nothing counted cached", async () => {
    const env = {
      ...resolveRuntimeConfig({ APP_ENV: "test", DATABASE_URL: dbUrl }),
    };
    const app = new Hono<AppEnv>();
    app.onError(onErrorHandler);
    app.use("*", async (c, next) => {
      c.set("store", targeted as StackMateDataStore);
      c.set("env", env);
      c.set("requestId", `req_od11_${randomUUID().slice(0, 8)}`);
      c.set("principal", null);
      await next();
    });
    registerPublicRoutes(app);

    const before = { ...targeted.queryMetrics };
    const res = await app.fetch(
      new Request(`http://localhost:8787/api/v1/public/sites/${siteKey}/products`, {
        method: "GET",
      }),
      env
    );
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as {
      data?: { items?: Array<{ slug?: string }>; total?: number };
    };
    assert.equal(body.data?.items?.length, 1);
    assert.equal(body.data?.items?.[0]?.slug, productSlug);
    // One uncached site lookup + one uncached catalog read (the
    // cached path fell back); cachedQueries does not move.
    assert.equal(targeted.queryMetrics.cachedQueries, before.cachedQueries);
    assert.equal(targeted.queryMetrics.uncachedQueries, before.uncachedQueries + 2);
  });
});

describe("OD-11 (d) — local/test envs keep working exactly as before", () => {
  it("local: process.env DATABASE_URL resolves when rawEnv has none", () => {
    const restore = setProcessDatabaseUrl(PROCESSENV_URL);
    try {
      const resolved = resolveRuntimeConfig({ APP_ENV: "local" });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, PROCESSENV_URL);
    } finally {
      restore();
    }
  });

  it("local: rawEnv DATABASE_URL beats process.env DATABASE_URL", () => {
    const restore = setProcessDatabaseUrl(PROCESSENV_URL);
    try {
      const resolved = resolveRuntimeConfig({ APP_ENV: "local", DATABASE_URL: RAWENV_URL });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, RAWENV_URL);
    } finally {
      restore();
    }
  });

  it("local: nothing configured anywhere resolves to the bare-local default, no throw", () => {
    const restore = setProcessDatabaseUrl(undefined);
    try {
      const resolved = resolveRuntimeConfig({ APP_ENV: "local" });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, DEFAULT_LOCAL_URL);
    } finally {
      restore();
    }
  });

  it("test: nothing configured anywhere resolves to the bare-local default, no throw", () => {
    const restore = setProcessDatabaseUrl(undefined);
    try {
      const resolved = resolveRuntimeConfig({ APP_ENV: "test" });
      assert.equal(resolved.HYPERDRIVE_NO_CACHE.connectionString, DEFAULT_LOCAL_URL);
    } finally {
      restore();
    }
  });
});
