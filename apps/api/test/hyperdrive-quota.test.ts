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

    // -- Batch B (2026-12-20) -------------------------------------
    it("principal + rate-limit CTE is ONE statement; 429 past the cap", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const targeted = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        const rate = {
          bucketKeyPrefix: "batchb-test:",
          bucketKeySuffix: ":127.0.0.1",
          maxRequests: 600,
        };
        const counter = countQueries();
        let found;
        try {
          found = await targeted.findStaffPrincipalByEmail(
            SUPER_ACTOR.user.email,
            rate
          );
        } finally {
          counter.restore();
        }
        assert.equal(counter.total(), 1, "principal+rate must be 1 query");
        assert.equal(found?.rateLimitCount, 1);
        assert.equal(found?.twoFactorRestricted, false);
        // Second hit increments the same bucket; a cap of 1 now 429s
        // with the same error checkRateLimit throws.
        await assert.rejects(
          targeted.findStaffPrincipalByEmail(SUPER_ACTOR.user.email, {
            ...rate,
            maxRequests: 1,
          }),
          (err: unknown) =>
            (err as { code?: string; statusCode?: number })?.code ===
              "RATE_LIMIT_EXCEEDED" &&
            (err as { statusCode?: number })?.statusCode === 429
        );
        // Unknown principal burns no bucket.
        const missing = await targeted.findStaffPrincipalByEmail(
          "nobody@stackmate.local",
          { ...rate, bucketKeyPrefix: "batchb-missing:" }
        );
        assert.equal(missing, null);
      } finally {
        await targeted.close();
      }
    });

    it("bearer session join is ONE statement; expired session burns nothing", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const client = new Client({ connectionString: dbUrl });
      await client.connect();
      try {
        await client.query(
          `INSERT INTO sessions (id, expires_at, token, user_id)
           VALUES ($1, NOW() + INTERVAL '1 hour', $2, $3),
                  ($4, NOW() - INTERVAL '1 hour', $5, $3)
           ON CONFLICT (id) DO NOTHING`,
          [
            "batchb-session-live",
            "batchb-live-token",
            SUPER_ACTOR.user.id,
            "batchb-session-expired",
            "batchb-expired-token",
          ]
        );
      } finally {
        await client.end();
      }
      const targeted = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        const rate = {
          bucketKeyPrefix: "batchb-bearer:",
          bucketKeySuffix: ":127.0.0.1",
          maxRequests: 600,
        };
        const counter = countQueries();
        let found;
        try {
          found = await targeted.findStaffPrincipalBySessionToken(
            "batchb-live-token",
            Date.now(),
            rate
          );
        } finally {
          counter.restore();
        }
        assert.equal(counter.total(), 1, "session join+rate must be 1 query");
        assert.equal(found?.user.email, SUPER_ACTOR.user.email);
        assert.equal(found?.sessionId, "batchb-session-live");
        assert.equal(found?.rateLimitCount, 1);
        assert.ok(found?.roles.includes("super_admin"));
        const expired = await targeted.findStaffPrincipalBySessionToken(
          "batchb-expired-token",
          Date.now(),
          rate
        );
        assert.equal(expired, null, "expired session must not resolve");
      } finally {
        await targeted.close();
      }
    });

    it("principal from loaded state costs ZERO statements", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const { resolveStaffPrincipal } = await import(
        "../src/modules/identity/service.ts"
      );
      const store = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        await store.loadState();
        const auth = {
          api: {
            getSession: async () => ({
              session: { id: "batchb-loaded-session" },
              user: { email: SUPER_ACTOR.user.email },
            }),
          },
        };
        const rateLimitApplied = { value: false };
        const counter = countQueries();
        let principal;
        try {
          principal = await resolveStaffPrincipal(store, {
            auth: auth as never,
            cookieHeader: "better-auth.session_token=batchb",
            rateLimit: {
              bucketKeyPrefix: "batchb-loaded:",
              bucketKeySuffix: ":127.0.0.1",
              maxRequests: 600,
            },
            rateLimitApplied,
          });
        } finally {
          counter.restore();
        }
        assert.equal(counter.total(), 0, "loaded-state principal: 0 queries");
        assert.equal(principal?.user.email, SUPER_ACTOR.user.email);
        assert.ok(principal?.roles.includes("super_admin"));
        assert.equal(
          rateLimitApplied.value,
          false,
          "rate bucket stays for the rate-limit middleware"
        );
      } finally {
        await store.close();
      }
    });

    it("targeted lists are ONE statement (customers/products/invoices)", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const { listCustomers } = await import(
        "../src/modules/customers/list.ts"
      );
      const { listProducts } = await import(
        "../src/modules/products/list.ts"
      );
      const { listInvoices } = await import(
        "../src/modules/invoices/list.ts"
      );
      const targeted = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        for (const run of [
          () => listCustomers(targeted, { q: "", limit: 10, page: 1 }),
          () => listProducts(targeted, { q: "", limit: 10, page: 1 }),
          () => listInvoices(targeted, { q: "", limit: 10, page: 1 }),
        ]) {
          const counter = countQueries();
          let result;
          try {
            result = await run();
          } finally {
            counter.restore();
          }
          assert.equal(counter.total(), 1, "list must be 1 query");
          assert.equal(typeof result.total, "number");
          assert.ok(Array.isArray(result.items));
        }
        // Empty page past the end still reports the true total
        // (count fallback), never a window-count 0 lie.
        const page2 = await listCustomers(targeted, {
          q: "",
          limit: 10,
          page: 99,
        });
        assert.equal(page2.items.length, 0);
        assert.equal(typeof page2.total, "number");
      } finally {
        await targeted.close();
      }
    });

    it("retention prune folds enabled tables into ONE statement", async () => {
      const { DrizzleStore } = await import(
        "../src/platform/db/drizzle-store.ts"
      );
      const targeted = await DrizzleStore.createTargeted({
        connectionString: dbUrl,
      });
      try {
        const counter = countQueries();
        let counts;
        try {
          counts = await targeted.pruneRetentionRows({
            trackingDays: 30,
            licenseEventsDays: 30,
          });
        } finally {
          counter.restore();
        }
        assert.equal(counter.total(), 1, "prune must be 1 query");
        assert.equal(counts.tracking_events, 0);
        assert.equal(counts.webhook_deliveries, 0);
        // All disabled (idle default): zero statements.
        const idle = countQueries();
        try {
          await targeted.pruneRetentionRows({});
        } finally {
          idle.restore();
        }
        assert.equal(idle.total(), 0, "disabled prune: 0 queries");
      } finally {
        await targeted.close();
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

describe("hyperdrive Batch B (2026-12-20) — security floor", () => {
  it("cookie session still verified by Better Auth; rate skip only when applied", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
    const identity = readFileSync(
      join(root, "apps/api/src/modules/identity/service.ts"),
      "utf8"
    );
    // Signed-cookie verification stays Better Auth's — Batch B does
    // not reimplement cookie HMAC or enable a session cookie cache.
    assert.match(identity, /auth\.api\.getSession/);
    const betterAuth = readFileSync(
      join(root, "apps/api/src/modules/identity/better-auth.ts"),
      "utf8"
    );
    assert.doesNotMatch(betterAuth, /cookieCache/);
    const rate = readFileSync(
      join(root, "apps/api/src/middleware/rate-limit.ts"),
      "utf8"
    );
    assert.match(rate, /principalRateLimitApplied/);
    assert.match(rate, /checkRateLimit/);
    const lists = readFileSync(
      join(root, "apps/api/src/modules/customers/list.ts"),
      "utf8"
    );
    assert.match(lists, /count\(\*\) OVER\(\)/);
  });
});

describe("hyperdrive cron self-throttle (2026-12-22 trigger drift)", () => {
  it("staging runs only minute 0, prod only minute % 5, manual always", async () => {
    const { cronTickAllowed } = await import("../src/scheduled.ts");
    const at = (minute: number) => ({
      cron: "* * * * *",
      scheduledTime: Date.UTC(2026, 11, 22, 10, minute),
    });
    // Every-minute deployed trigger (drift) must be throttled in code.
    assert.equal(cronTickAllowed("staging", at(0)), true);
    assert.equal(cronTickAllowed("staging", at(1)), false);
    assert.equal(cronTickAllowed("staging", at(5)), false);
    assert.equal(cronTickAllowed("production", at(0)), true);
    assert.equal(cronTickAllowed("production", at(5)), true);
    assert.equal(cronTickAllowed("production", at(1)), false);
    assert.equal(cronTickAllowed("production", at(7)), false);
    assert.equal(cronTickAllowed("staging", undefined), true);
    assert.equal(cronTickAllowed("production", {}), true);
  });
  it("gate runs before store creation; /ready probe is cached", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
    const app = readFileSync(join(root, "apps/api/src/app.ts"), "utf8");
    const gate = app.indexOf("cronTickAllowed(env.APP_ENV, event)");
    const store = app.indexOf("resolveRequestStore(env, ctx, { cron: true })");
    assert.ok(gate > 0 && store > gate, "cron gate must precede store creation");
    assert.match(app, /readyProbeCache/);
  });
});
