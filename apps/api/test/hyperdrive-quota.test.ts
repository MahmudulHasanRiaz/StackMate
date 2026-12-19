/**
 * Hyperdrive quota regression guard (2026-12-18).
 *
 * 2026-12-17 burned 37.93k Hyperdrive queries (prod 33.12k +
 * staging 4.81k) with near-zero real users; idle cron modelled only
 * 2,736/day, so per-request overhead dominated: principal lookup
 * (3 queries), auth-config cache miss (3), signing fingerprint on
 * every full-load create (1), lease+close ROLLBACK probes (2),
 * full loads for logo/manifest/avatar/signing-keys, heartbeat
 * UPDATE on every licence validate.
 *
 * These tests pin the reductions: targeted allowlist entries,
 * hourly heartbeat throttle, and (DB-gated) one-statement principal
 * + auth-config loads.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { isTargetedOnlyRoute } from "../src/platform/db/targeted-routes.ts";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import { validateLicenseInstallationTargeted } from "../src/modules/licensing/service.ts";
import {
  computeInstallationIdHash,
  computeLicenseKeyVerifierV2,
  generateFormattedLicenseKey,
} from "../src/platform/crypto/index.ts";
import {
  DATABASE_URL,
  SUPER_ACTOR,
  seedCustomer,
  seedLicense,
  seedProduct,
  setupTestDb,
} from "./customer-order-helpers.ts";

describe("hyperdrive quota — targeted allowlist", () => {
  it("brand/avatar/signing-keys GETs are targeted, mutations are not", () => {
    for (const path of [
      "/api/v1/logo",
      "/api/v1/logo-dark",
      "/manifest.webmanifest",
      "/api/v1/admin/me/avatar",
      "/api/v1/licenses/signing-keys",
    ]) {
      assert.ok(isTargetedOnlyRoute(path, "GET"), `${path} must be targeted`);
      assert.equal(isTargetedOnlyRoute(path, "POST"), null, `${path} POST`);
    }
    assert.equal(
      isTargetedOnlyRoute("/api/v1/licenses/signing-keys", "GET")?.loadSigningKey,
      true
    );
    // Dashboard/detail still full-load (state computation) — the
    // saving there is deferred signing keys + merged principal.
    assert.equal(
      isTargetedOnlyRoute("/api/v1/admin/analytics/dashboard-stream", "GET"),
      null
    );
  });
});

describe("hyperdrive quota — licence heartbeat throttle", () => {
  it("validate within an hour does not rewrite last_seen_at; after an hour it does", async () => {
    const store = new StackMateDataStore();
    const secret = "quota-test-verifier-secret";
    const product = seedProduct(store.state, { code: "QUOTA" });
    const customer = seedCustomer(store.state);
    const { rawKey } = generateFormattedLicenseKey(product.code);
    const recent = new Date(Date.now() - 60_000).toISOString();
    const license = seedLicense(store.state, {
      product_id: product.id,
      customer_id: customer.id,
      license_key_hash: computeLicenseKeyVerifierV2(rawKey, secret),
    });
    const activation = {
      id: randomUUID(),
      license_id: license.id,
      installation_id_hash: computeInstallationIdHash(license.id, "quota-install"),
      domain_normalized: null,
      environment: "production" as const,
      status: "active" as const,
      activated_at: recent,
      last_seen_at: recent,
      deactivated_at: null,
      metadata: {},
      created_at: recent,
    };
    license.activations.push(activation);
    const input = {
      license_key: rawKey,
      product_code: product.code,
      installation_id: "quota-install",
    };
    const config = { verifierSecret: secret, issuerUrl: "http://localhost" };

    const first = await validateLicenseInstallationTargeted(store, input, config);
    assert.equal(first.valid, true);
    assert.equal(
      activation.last_seen_at,
      recent,
      "recent heartbeat must not be rewritten (one UPDATE saved)"
    );

    activation.last_seen_at = new Date(Date.now() - 3_700_000).toISOString();
    const second = await validateLicenseInstallationTargeted(store, input, config);
    assert.equal(second.valid, true);
    assert.ok(
      Date.now() - new Date(activation.last_seen_at).getTime() < 60_000,
      "stale heartbeat must refresh"
    );
  });
});

describe.skipIf(!DATABASE_URL)(
  "hyperdrive quota — one-statement auth loads (Postgres)",
  () => {
    let cleanup: () => Promise<void>;
    let dbUrl: string;

    beforeAll(async () => {
      const setup = await setupTestDb("stackmate_test_quota");
      cleanup = setup.cleanup;
      const url = new URL(DATABASE_URL!);
      url.pathname = "/stackmate_test_quota";
      dbUrl = url.toString();
      await setup.store.withTransaction((state) => {
        const role = state.roles.find((r) => r.key === "super_admin")!;
        state.user_roles.push({
          user_id: SUPER_ACTOR.user.id,
          role_id: role.id,
          assigned_at: new Date().toISOString(),
        });
      });
      await setup.store.close();
    }, 120_000);

    afterAll(async () => {
      const { drainConnectionCache } = await import(
        "../src/platform/db/connection-cache.ts"
      );
      drainConnectionCache();
      await cleanup?.();
    });

    function countQueries() {
      let total = 0;
      const orig = Client.prototype.query as (...args: unknown[]) => unknown;
      const patched = function (this: unknown, ...args: unknown[]) {
        total += 1;
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      };
      Client.prototype.query = patched as never;
      return {
        total: () => total,
        restore: () => {
          Client.prototype.query = orig as never;
        },
      };
    }

    it("findStaffPrincipalByEmail is ONE statement with roles+permissions+policy", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const targeted = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        const counter = countQueries();
        let principal;
        try {
          principal = await targeted.findStaffPrincipalByEmail(
            SUPER_ACTOR.user.email
          );
        } finally {
          counter.restore();
        }
        assert.equal(counter.total(), 1, "principal lookup must be 1 query");
        assert.ok(principal);
        assert.ok(principal.roles.includes("super_admin"));
        assert.ok(principal.permissions.length > 0);
        assert.ok(Array.isArray(principal.twoFactorPolicy));
      } finally {
        await targeted.close();
      }
    });

    it("loadAuthConfig cache miss is ONE statement", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const { loadAuthConfig, invalidateAuthConfigCache } = await import(
        "../src/modules/auth-config/service.ts"
      );
      const targeted = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        const cacheKey = `${dbUrl}?quota-test=1`;
        invalidateAuthConfigCache(cacheKey);
        const counter = countQueries();
        let config;
        try {
          config = await loadAuthConfig(
            targeted.drizzleDb as never,
            { encryptionKey: "quota-test-key", keyVersion: "v3" },
            cacheKey
          );
        } finally {
          counter.restore();
        }
        assert.equal(counter.total(), 1, "auth-config miss must be 1 query");
        assert.equal(config.oauth.length, 2);
        assert.equal(config.twoFactorPolicy.global, "off");
        assert.equal(typeof config.smtp.enabled, "boolean");
      } finally {
        await targeted.close();
      }
    });

    it("cron store is targeted with no full load; loadState clears targetedOnly", async () => {
      const { createRequestStore } = await import("../src/index.ts");
      const { resolveRuntimeConfig } = await import("../src/env.ts");
      const env = {
        ...resolveRuntimeConfig({ APP_ENV: "test" }),
        HYPERDRIVE_NO_CACHE: { connectionString: dbUrl },
      } as never;
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const cronStore = (await createRequestStore(
        env,
        undefined,
        undefined,
        true
      )) as Awaited<ReturnType<typeof DrizzleStore.createTargeted>>;
      try {
        assert.equal(cronStore.targetedOnly, true);
        assert.equal(cronStore.state.users.length, 0, "idle cron: no load");
        await cronStore.loadState();
        assert.equal(cronStore.targetedOnly, false);
        assert.ok(cronStore.state.users.length > 0);
      } finally {
        await cronStore.close();
      }
    });
  }
);

describe("hyperdrive deep-cut (2026-12-19)", () => {
  it("public routes skip principal resolution; admin/graphql keep it", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
    const auth = readFileSync(join(root, "apps/api/src/middleware/auth.ts"), "utf8");
    assert.match(auth, /!pathname\.startsWith\("\/api\/v1\/admin"\)/);
    assert.match(auth, /pathname !== "\/api\/v1\/graphql"/);
    // Security floor unchanged: rate-limit + principal statements stay.
    const rate = readFileSync(join(root, "apps/api/src/middleware/rate-limit.ts"), "utf8");
    assert.match(rate, /checkRateLimit/);
  });

  it("avatar is immutable-cached and licence detail embeds activations", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
    const core = readFileSync(join(root, "apps/api/src/routes/admin/core.ts"), "utf8");
    assert.match(core, /private, max-age=86400, immutable/);
    const licenses = readFileSync(
      join(root, "apps/admin/src/sections/licenses.tsx"),
      "utf8"
    );
    assert.doesNotMatch(licenses, /\/activations`,\s*\n\s*\);/);
    assert.match(licenses, /query\.data\?\.activations/);
    const stream = readFileSync(
      join(root, "apps/admin/src/lib/useDashboardStream.ts"),
      "utf8"
    );
    assert.match(stream, /dataUpdatedAt < 30_000/);
  });
});
