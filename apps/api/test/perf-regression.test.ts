/**
 * Perf regression tests (2026-11-15) — the staging slowness fix, as
 * reverted the same evening.
 *
 * Staging measured 13–35s per request: every request ran a fresh pg
 * Client + connect + detectCapabilities + assertRequiredTables + a
 * 48-query sequential full-state load, and every withTransaction
 * re-ran the full load. The Batch 0 fix (ONE combined JSON load
 * statement, caps/tables cached, ONE shared pg Client per Worker
 * isolate) cut that to ~10 queries/request — but the shared client
 * poisoned warm isolates: its per-client promise-chain queue created
 * promises in one request and awaited them in another, which throws
 * under Cloudflare's handle_cross_request_promise_resolution flag
 * (live Worker logs, 12/12 store-dependent calls failing). The
 * revert (ADR-0005, evening amendment) keeps the combined load + the
 * caps/tables cache and goes back to REQUEST-SCOPED clients: one
 * fresh client per create(), closed when the request finishes. These
 * tests pin the reverted behavior so it cannot silently regress:
 *
 *  1. Caps/tables are detected once per connection string (plain-value
 *     cache), not once per create(); a different connection string
 *     re-detects.
 *  2. The combined load returns the same state a fresh store sees
 *     (per-table row counts + exact seeded rows).
 *  3. Concurrent withTransactions on SEPARATE stores (own clients) do
 *     not corrupt each other (the advisory lock serializes writers).
 *  4. close() parks the store's client in the per-isolate connection
 *     cache for the next store instead of ending it (B-01 reuse,
 *     2026-11-27) — the closed STORE still refuses further use, and
 *     the next store leases the parked client. What must never return
 *     is the 2026-11-15 failure: a module-level promise queue shared
 *     across requests.
 *  5. App-level GET /api/v1/health + GET /api/v1/setup-status stay
 *     cheap in pg queries per request (was 55 + 51 before Batch 0;
 *     ~10 with the singleton). A-10 (2026-11-25) moved both endpoints
 *     BEFORE any store resolution: health answers with no database at
 *     all, setup-status with one SELECT EXISTS on a lightweight
 *     throwaway client — so neither calls the request-scoped
 *     storeFactory at all (0 store creations). The lease property for
 *     store-backed requests (one request per client at a time;
 *     concurrent stores hold distinct clients) is pinned by tests
 *     3 and 4 instead.
 *
 * Requires DATABASE_URL (same convention as the other Postgres suites);
 * skips cleanly without it. Uses its own database
 * (stackmate_perf_regression) built from the migration journal.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client } from "pg";
import { createStackMateApp } from "../src/app.ts";
import { resolveRuntimeConfig } from "../src/env.ts";
import type { CustomerRecord } from "../src/platform/db/store.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const REGRESSION_DB_NAME = "stackmate_perf_regression";
const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../db/migrations"
);

if (!DATABASE_URL) {
  console.log(
    "[perf-regression] DATABASE_URL is not set — skipping. Set DATABASE_URL to a test " +
      "database (e.g. postgresql://postgres:postgres@127.0.0.1:5432/stackmate_test) to run it."
  );
}

const MAINTENANCE_URL =
  "postgresql://postgres:postgres@127.0.0.1:5432/postgres";

function makeCustomer(tag: string): CustomerRecord {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    customer_number: `CUST-PERF-${tag}-${randomUUID().slice(0, 8).toUpperCase()}`,
    customer_type: "person",
    name: `Perf Regression Customer ${tag}`,
    email: `perf-${tag.toLowerCase()}@stackmate.local`,
    normalized_email: `perf-${tag.toLowerCase()}@stackmate.local`,
    phone: null,
    normalized_phone: null,
    whatsapp: null,
    credit_balance_minor: 0,
    company_name: null,
    website: null,
    country_code: "BD",
    status: "active",
    registration_source: "admin",
    notes: "created by perf-regression.test.ts",
    created_at: now,
    updated_at: now,
  };
}

/**
 * Count queries issued on EVERY pg Client while patched (restores the
 * original after). Request-scoped clients are created inside
 * DrizzleStore.create, so per-client patching can no longer see them —
 * prototype patching counts the true per-request total instead.
 */
function countQueriesGlobally() {
  let count = 0;
  let infoSchema = 0;
  const orig = Client.prototype.query as (...args: unknown[]) => unknown;
  const patched = function (this: unknown, ...args: unknown[]) {
    count += 1;
    const sql = String((args[0] as { text?: unknown } | undefined)?.text ?? args[0] ?? "");
    if (sql.includes("information_schema")) infoSchema += 1;
    return (orig as (...a: unknown[]) => unknown).apply(this, args);
  };
  Client.prototype.query = patched as never;
  return {
    reset() {
      count = 0;
      infoSchema = 0;
    },
    counts() {
      return { count, infoSchema };
    },
    restore() {
      Client.prototype.query = orig as never;
    },
  };
}

describe.skipIf(!DATABASE_URL)("perf regression (Postgres)", () => {
  let regressionDbUrl = "";
  let env: ReturnType<typeof resolveRuntimeConfig>;
  let storeA: Awaited<ReturnType<typeof import("../src/platform/db/drizzle-store.ts").DrizzleStore.create>>;
  const extraStores: Array<{ close: () => Promise<void> }> = [];

  async function freshStore() {
    const { DrizzleStore } = await import(
      "../src/platform/db/drizzle-store.ts"
    );
    const next = await DrizzleStore.create({
      connectionString: regressionDbUrl,
    });
    extraStores.push(next);
    return next;
  }

  beforeAll(async () => {
    env = resolveRuntimeConfig({ APP_ENV: "test" });
    const maintenance = new Client({ connectionString: MAINTENANCE_URL });
    await maintenance.connect();
    await maintenance.query(`DROP DATABASE IF EXISTS "${REGRESSION_DB_NAME}"`);
    await maintenance.query(`CREATE DATABASE "${REGRESSION_DB_NAME}"`);
    await maintenance.end();
    regressionDbUrl = `postgresql://postgres:postgres@127.0.0.1:5432/${REGRESSION_DB_NAME}`;
    const admin = new Client({ connectionString: regressionDbUrl });
    await admin.connect();
    const journal = JSON.parse(
      await readFile(path.join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8")
    ) as { entries: Array<{ tag: string }> };
    for (const entry of journal.entries) {
      const sql = await readFile(
        path.join(MIGRATIONS_DIR, `${entry.tag}.sql`),
        "utf8"
      );
      await admin.query(sql);
    }
    await admin.end();
    storeA = await freshStore();
  }, 120_000);

  afterAll(async () => {
    for (const s of extraStores) await s.close().catch(() => {});
    await storeA?.close().catch(() => {});
    const maintenance = new Client({ connectionString: MAINTENANCE_URL });
    await maintenance.connect();
    await maintenance
      .query(`DROP DATABASE IF EXISTS "${REGRESSION_DB_NAME}"`)
      .catch(() => {});
    await maintenance.end();
  }, 120_000);

  it("queries capabilities + required tables once per connection string, not per create()", async () => {
    const { DrizzleStore } = await import(
      "../src/platform/db/drizzle-store.ts"
    );
    // A fresh connection string (new cache key), so the first create
    // pays the schema checks.
    const probeUrl = `${regressionDbUrl}?application_name=perf-caps-probe`;
    const counter = countQueriesGlobally();
    try {
      const first = await DrizzleStore.create({ connectionString: probeUrl });
      const firstCounts = counter.counts();
      assert.ok(
        firstCounts.infoSchema >= 2,
        `first create on a fresh connection string should run the schema checks (saw ${firstCounts.infoSchema} information_schema queries)`
      );
      counter.reset();
      const second = await DrizzleStore.create({ connectionString: probeUrl });
      const secondCounts = counter.counts();
      assert.equal(
        secondCounts.infoSchema,
        0,
        `second create on the same connection string must not re-run schema checks (saw ${secondCounts.infoSchema})`
      );
      // And the second create is cheaper overall: load (1) + signing-key
      // section (BEGIN + lock + 2 SELECTs + COMMIT = 5) = 6 queries.
      assert.ok(
        secondCounts.count <= 8,
        `second create should issue ~6 queries, saw ${secondCounts.count}`
      );
      await first.close();
      await second.close();
      // A DIFFERENT connection string is a different cache key and
      // re-detects (no cross-database leakage of the plain-value cache).
      counter.reset();
      const third = await DrizzleStore.create({
        connectionString: `${regressionDbUrl}?application_name=perf-caps-probe-2`,
      });
      const thirdCounts = counter.counts();
      assert.ok(
        thirdCounts.infoSchema >= 2,
        `create on a different connection string must re-run schema checks (saw ${thirdCounts.infoSchema})`
      );
      await third.close();
    } finally {
      counter.restore();
    }
  }, 60_000);

  it("combined load returns the same state a fresh store sees", async () => {
    const seeded = [makeCustomer("LOAD-A"), makeCustomer("LOAD-B")];
    await storeA.withTransaction((state) => {
      for (const c of seeded) state.customers.push(c);
    });
    const storeB = await freshStore();
    await storeB.loadState();
    const a = await storeA.loadState();
    // Same DB content, same load path: identical row counts everywhere.
    const counts = (s: typeof a) =>
      Object.fromEntries(
        Object.entries(s)
          .filter(([, v]) => Array.isArray(v))
          .map(([k, v]) => [k, (v as unknown[]).length])
      );
    assert.deepEqual(counts(storeB.state), counts(a));
    // Exact seeded rows, field for field (timestamps included — the
    // combined JSON load must reproduce the direct-pg values).
    const byId = new Map(a.customers.map((c) => [c.id, c]));
    for (const c of seeded) {
      const loaded = storeB.state.customers.find((x) => x.id === c.id);
      assert.ok(loaded, `seeded customer ${c.id} visible in fresh load`);
      assert.deepEqual(loaded, byId.get(c.id));
    }
  }, 60_000);

  it("A-11: a staff-principal lookup costs a few targeted queries, never a full load", async () => {
    const { DrizzleStore } = await import(
      "../src/platform/db/drizzle-store.ts"
    );
    // Seed a user + super_admin assignment (roles come from migration 0001).
    const userId = randomUUID();
    const email = `perf-principal-${randomUUID().slice(0, 8)}@stackmate.local`;
    await storeA.withTransaction((state) => {
      state.users.push({
        id: userId,
        name: "Perf Principal",
        email,
        email_verified: true,
        password_hash: "test-only-hash",
        two_factor_enabled: false,
        status: "active",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const role = state.roles.find((r) => r.key === "super_admin")!;
      state.user_roles.push({
        user_id: userId,
        role_id: role.id,
        assigned_at: new Date().toISOString(),
      });
    });
    const targeted = await DrizzleStore.createTargeted({
      connectionString: regressionDbUrl,
    });
    extraStores.push(targeted);
    // The combined load's marker is its per-table alias fingerprint —
    // a principal lookup must issue zero of them (ONE statement since
    // the 2026-12-18 quota fix; it uses json_agg itself).
    let jsonAgg = 0;
    let total = 0;
    const orig = Client.prototype.query as (...args: unknown[]) => unknown;
    const patched = function (this: unknown, ...args: unknown[]) {
      total += 1;
      const sql = String(
        (args[0] as { text?: unknown } | undefined)?.text ?? args[0] ?? ""
      );
      if (sql.includes('AS "audit"') && sql.includes('AS "users"')) jsonAgg += 1;
      return (orig as (...a: unknown[]) => unknown).apply(this, args);
    };
    Client.prototype.query = patched as never;
    try {
      const principal = await targeted.findStaffPrincipalByEmail(email);
      assert.ok(principal);
      assert.equal(principal.user.email, email);
      assert.ok(principal.roles.includes("super_admin"));
      assert.ok(principal.permissions.length > 0);
    } finally {
      Client.prototype.query = orig as never;
    }
    assert.equal(jsonAgg, 0, "principal lookup ran the combined full-state load");
    assert.equal(total, 1, `principal lookup should take 1 query, saw ${total}`);
  }, 60_000);

  it("concurrent withTransactions on separate stores (own clients) do not corrupt", async () => {
    const storeB = await freshStore();
    const tags = Array.from({ length: 8 }, (_, i) => `CONC-${i}`);
    await Promise.all(
      tags.map((tag, i) =>
        (i % 2 === 0 ? storeA : storeB).withTransaction((state) => {
          state.customers.push(makeCustomer(tag));
        })
      )
    );
    const fresh = await storeA.loadState();
    for (const tag of tags) {
      assert.ok(
        fresh.customers.some((c) => c.name === `Perf Regression Customer ${tag}`),
        `customer ${tag} survived concurrent transactions`
      );
    }
  }, 60_000);

  it("close() parks the store's client for reuse; the closed store refuses further use", async () => {
    const doomed = await freshStore();
    const doomedClient = doomed.pgClient;
    await doomed.close();
    // B-01 reuse (2026-11-27): close() parks the client in the
    // per-isolate connection cache instead of ending it — the next
    // store leases the SAME client object, so no new connect happens.
    // The closed STORE itself still refuses further use.
    await assert.rejects(doomed.loadState(), /closed/);
    const next = await freshStore();
    assert.equal(
      next.pgClient,
      doomedClient,
      "next store must lease the parked client"
    );
    const state = await next.loadState();
    assert.ok(Array.isArray(state.customers));
  }, 60_000);

  it("health + setup-status answer before any store (A-10) and stay cheap", async () => {
    const { DrizzleStore } = await import(
      "../src/platform/db/drizzle-store.ts"
    );
    // A-10: /health and /setup-status answer BEFORE any store
    // resolution (app.ts early path) — health with no database at all,
    // setup-status with one SELECT EXISTS on a lightweight throwaway
    // pg Client (not via storeFactory, closed before answering). So the
    // factory must NOT be called for these requests, and the per-request
    // pg query count is 0 (health) / 1 (setup-status). The old assertion
    // (6 store creations, one fresh client per request) pinned the
    // pre-A-10 design and contradicts the shipped early path.
    const createdClients: Client[] = [];
    const app = createStackMateApp({
      storeFactory: async () => {
        const store = await DrizzleStore.create({
          connectionString: regressionDbUrl,
        });
        createdClients.push(store.pgClient);
        return store;
      },
    });
    const counter = countQueriesGlobally();
    const healthMs: number[] = [];
    const setupMs: number[] = [];
    const healthQueries: number[] = [];
    const setupQueries: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        counter.reset();
        const t0 = process.hrtime.bigint();
        const h = await app.fetch(
          new Request("http://localhost:8787/api/v1/health"),
          env
        );
        const t1 = process.hrtime.bigint();
        assert.equal(h.status, 200, await h.text());
        healthMs.push(Number(t1 - t0) / 1e6);
        healthQueries.push(counter.counts().count);
        counter.reset();
        const t2 = process.hrtime.bigint();
        const s = await app.fetch(
          new Request("http://localhost:8787/api/v1/setup-status"),
          env
        );
        const t3 = process.hrtime.bigint();
        const setupText = await s.text();
        assert.equal(s.status, 200, setupText);
        const body = JSON.parse(setupText) as {
          data?: { setup_required?: unknown };
        };
        assert.equal(body.data?.setup_required, true);
        assert.deepEqual(Object.keys(body.data ?? {}).sort(), ["setup_required"]);
        setupMs.push(Number(t3 - t2) / 1e6);
        setupQueries.push(counter.counts().count);
      }
    } finally {
      counter.restore();
    }
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    console.log(
      `PERF-REGRESSION health ms: ${healthMs.map((v) => v.toFixed(0)).join(", ")} avg ${avg(healthMs).toFixed(0)}`
    );
    console.log(
      `PERF-REGRESSION setup-status ms: ${setupMs.map((v) => v.toFixed(0)).join(", ")} avg ${avg(setupMs).toFixed(0)}`
    );
    console.log(
      `PERF-REGRESSION pg queries per health request: ${healthQueries.join(", ")}`
    );
    console.log(
      `PERF-REGRESSION pg queries per setup-status request: ${setupQueries.join(", ")}`
    );
    // Structural (A-10): neither endpoint resolves a store.
    assert.equal(createdClients.length, 0, `expected 0 store creations, saw ${createdClients.length}`);
    // Before Batch 0: create 55 queries + setup-status 51 = 106 per
    // request. With the singleton: create ~6 + handler (BEGIN + lock +
    // load + COMMIT = 4) = ~10. A-10 removes the store entirely:
    // health 0 queries, setup-status exactly the one EXISTS probe
    // (bound 2 leaves headroom; a fallthrough to the store path would
    // blow past it and fail loudly here).
    for (const q of healthQueries) {
      assert.equal(q, 0, `health request issued ${q} pg queries (expected 0)`);
    }
    for (const q of setupQueries) {
      assert.ok(q >= 1 && q <= 2, `setup-status request issued ${q} pg queries (expected 1, bound 2)`);
    }
  }, 60_000);
});
