/**
 * StackMate Central API — composition root (Hono migration wiring).
 *
 * This file is COMPOSITION ONLY (~200 lines). All HTTP routing lives
 * in the Hono app (`./hono-app.ts` + `./routes/`), all middleware in
 * `./middleware/`, all cron jobs in `./scheduled.ts`. Nothing here
 * handles a route, a service, or a query.
 *
 * Wiring (the point of this file):
 * - `createStackMateApp` keeps the exact contract the Worker
 *   entrypoint (`./index.ts`) and the tests use: `{ store, fetch,
 *   scheduled }`, with `storeFactory` mode (fresh DrizzleStore per
 *   request) or injected-store mode.
 * - `fetch` resolves env fail-closed per request, answers the A-10
 *   early paths (GET /health, /ready, /setup-status) WITHOUT opening
 *   a store, then delegates to the Hono app (`createHonoApp`) by
 *   default. The Hono middleware chain owns the request-store
 *   lifecycle (open lazily, close in `requestStore`'s `finally`) —
 *   this file never closes a Hono-path store itself, so there is no
 *   double-close.
 * - The pre-Hono legacy handler and its HONO_ENABLED rollback flag
 *   were deleted in audit Round B (Hono live-verified on staging:
 *   sign-in/sign-out/dashboard/orders/customers).
 * - `scheduled` (cron) does NOT go through Hono — it resolves env +
 *   store, runs `./scheduled.ts` (`runScheduledJobs`), and closes a
 *   factory-created store in `finally`, exactly like the old
 *   `handleScheduled`.
 */
import { randomUUID } from "node:crypto";
import {
  createSuccessEnvelope,
} from "../../../packages/contracts/src/index.ts";
import {
  resolveRuntimeConfig,
  type StackMateBindings,
  type WorkerExecutionContext,
} from "./env.ts";
import { StackMateDataStore } from "./platform/db/store.ts";
import { isSuperAdminProvisioned } from "./modules/identity/service.ts";
import { buildStandardHeaders } from "./middleware/shared.ts";
import { createHonoApp } from "./hono-app.ts";
import { cronTickAllowed, runScheduledJobs, type ScheduledJobResult } from "./scheduled.ts";
import migrationJournal from "../../../db/migrations/meta/_journal.json" with { type: "json" };

/**
 * Latest migration tag the deployed code expects the DB to have applied,
 * derived from the migration journal (single source of truth) — never
 * hardcode a tag here: a new migration must move /ready's expectation
 * automatically (0038 shipped while a hardcoded 0037 made /ready fail).
 */
export const EXPECTED_MIGRATION: string =
  migrationJournal.entries[migrationJournal.entries.length - 1]!.tag;

/**
 * Per-request store factory: builds (or returns) the store for one request
 * from the already-resolved env. Used by the Worker entrypoint so every
 * request gets a fresh DrizzleStore instead of a module-level shared store.
 *
 * B-01: the factory MAY receive the request pathname in `opts.path`
 * (`ensureRequestStore`, `middleware/shared.ts`, passes `c.req.path`).
 * The Worker entrypoint's factory (`apps/api/src/index.ts`
 * `createRequestStore`) uses it to decide between a full-load store
 * (`DrizzleStore.create`) and a targeted store
 * (`DrizzleStore.createTargeted`) for allowlisted routes (see
 * `platform/db/targeted-routes.ts`). The third arg is optional and
 * backward compatible — existing factories (tests, injected-store
 * wrappers) that ignore it keep working unchanged, and callers that
 * have no request path (cron: `handleScheduled` below) simply omit it
 * and always get a full-load store.
 */
export interface StackMateStoreFactoryOptions {
  /** The request pathname (e.g. "/api/v1/public/catalog"), when known. */
  path?: string;
  /** The request HTTP method — the targeted allowlist is method-aware (M1). */
  method?: string;
  /**
   * True for the cron (scheduled) invocation: the factory returns a
   * targeted store with NO full-state load — cron jobs load lazily
   * only when work exists (Hyperdrive quota, 2026-12-18: idle ticks
   * paid full load + signing fingerprint every 5 minutes).
   */
  cron?: boolean;
}

export type StackMateStoreFactory = (
  env: StackMateBindings,
  ctx?: WorkerExecutionContext,
  opts?: StackMateStoreFactoryOptions
) => Promise<StackMateDataStore>;

export interface StackMateAppInstance {
  /**
   * The construction-time store, when the app was built with an injected
   * (or default in-memory) store. `null` in `storeFactory` mode: there is
   * no single store — one is resolved per request via the factory.
   */
  readonly store: StackMateDataStore | null;
  fetch(
    request: Request,
    rawEnv?: Partial<StackMateBindings>,
    ctx?: WorkerExecutionContext
  ): Promise<Response>;
  scheduled(
    event: { cron?: string; scheduledTime?: number },
    rawEnv?: Partial<StackMateBindings>,
    ctx?: WorkerExecutionContext
  ): Promise<ScheduledJobResult>;
}

/** Per-isolate /ready probe cache (see fetchHandler). */
const readyProbeCache = new Map<
  string,
  { body: Record<string, unknown>; status: number; expiresAt: number }
>();

export function createStackMateApp(
  existingStore?: StackMateDataStore
): StackMateAppInstance;
export function createStackMateApp(options: {
  storeFactory: StackMateStoreFactory;
}): StackMateAppInstance;
export function createStackMateApp(
  existingStoreOrOptions?: StackMateDataStore | { storeFactory: StackMateStoreFactory }
): StackMateAppInstance {
  const storeFactory =
    existingStoreOrOptions && "storeFactory" in existingStoreOrOptions
      ? existingStoreOrOptions.storeFactory
      : undefined;
  const injectedStore = storeFactory
    ? undefined
    : ((existingStoreOrOptions as StackMateDataStore | undefined) ??
      new StackMateDataStore());

  /**
   * Resolve the store for one request. In `storeFactory` mode the factory
   * decides (Worker entrypoint: fresh DrizzleStore per request). Otherwise
   * the construction-time injected/default store is returned.
   */
  async function resolveRequestStore(
    env: StackMateBindings,
    ctx?: WorkerExecutionContext,
    opts?: StackMateStoreFactoryOptions
  ): Promise<StackMateDataStore> {
    if (storeFactory) return storeFactory(env, ctx, opts);
    if (!injectedStore) {
      throw new Error("No data store is configured for this request.");
    }
    return injectedStore;
  }

  /**
   * End a factory-owned (per-request) store's resources. Only the
   * DrizzleStore owns anything closeable (its request-scoped pg
   * Client); the in-memory store has no dispose/close and this is a
   * no-op for it. Called only for storeFactory mode, where the factory
   * created the store for this request — an injected store's lifetime
   * belongs to its owner and is never closed here. Never throws: a
   * close failure must not mask the request's response (or the cron
   * result).
   */
  async function closeRequestStore(store: StackMateDataStore): Promise<void> {
    const dispose = (
      store as unknown as { dispose?: () => Promise<void> }
    ).dispose;
    if (typeof dispose === "function") {
      await dispose.call(store).catch(() => {});
    }
  }

  /** Build the Hono app for this request's resolved env. */
  function buildHonoApp(env: StackMateBindings) {
    if (storeFactory) return createHonoApp({ env, storeFactory });
    // Injected-store mode: injectedStore is always defined here
    // (createStackMateApp defaulted it when no factory was given).
    return createHonoApp({ env, store: injectedStore! });
  }

  /**
   * Fetch entrypoint: env is resolved FIRST and fail-closed — in
   * staging/production resolveRuntimeConfig throws without a database
   * connection (the HYPERDRIVE_NO_CACHE binding or a DATABASE_URL
   * secret/var — OD-11: Hyperdrive is optional) and without required
   * secrets, and that throw propagates here instead of ever serving
   * from a silent in-memory store.
   * The A-10 early paths answer before any store resolution; everything
   * else delegates to the Hono app.
   */
  async function fetchHandler(
    request: Request,
    rawEnv?: Partial<StackMateBindings>,
    ctx?: WorkerExecutionContext
  ): Promise<Response> {
    const env = resolveRuntimeConfig(rawEnv);
    const requestId = `req_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const trustedOrigins = env.TRUSTED_ORIGINS.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const originHeader = request.headers.get("Origin");
    const earlyUrl = new URL(request.url);
    const earlyPathname = earlyUrl.pathname.replace(/\/+$/, "") || "/";
    const earlyMethod = request.method.toUpperCase();
    const earlyResponse = (data: unknown, status = 200) =>
      new Response(JSON.stringify(createSuccessEnvelope(data, requestId)), {
        status,
        headers: buildStandardHeaders(requestId, originHeader, trustedOrigins),
      });

    // A-10: /health and /ready answer BEFORE any store resolution —
    // the cheapest, most-polled endpoints used to pay a full store
    // creation (~10 pg queries + a fresh connect) for a one-bit answer.
    // P0-6: /ready is DB-BACKED readiness (SELECT 1 + migrations
    // table at the expected latest tag); /health stays cheap liveness.
    if (earlyMethod === "GET" && earlyPathname === "/api/v1/ready") {
      const expectedMigration = EXPECTED_MIGRATION;
      // Hyperdrive quota (2026-12-22): /ready is the endpoint uptime
      // pollers hammer; each poll was 1 Hyperdrive query. Cache the
      // probe verdict per isolate for 30s (5s when not ready) — a new
      // deploy/version starts a fresh isolate, so release smoke still
      // probes live; migration-state detection lags at most 30s.
      const readyCacheKey = `${env.HYPERDRIVE_NO_CACHE.connectionString}|${expectedMigration}`;
      const cachedReady = readyProbeCache.get(readyCacheKey);
      if (cachedReady && cachedReady.expiresAt > Date.now()) {
        return earlyResponse(
          { ...cachedReady.body, timestamp: new Date().toISOString() },
          cachedReady.status
        );
      }
      try {
        const { Client } = await import("pg");
        const probe = new Client({
          connectionString: env.HYPERDRIVE_NO_CACHE.connectionString,
          connectionTimeoutMillis: 10_000,
          query_timeout: 10_000,
        });
        try {
          await probe.connect();
          const res = await probe.query(
            "SELECT tag FROM __stackmate_migrations ORDER BY id DESC LIMIT 1"
          );
          const latestApplied = res.rows[0]?.tag ?? null;
          const ready = latestApplied === expectedMigration;
          const body = {
            status: ready ? "ready" : "not_ready",
            service: "stackmate-api",
            environment: env.APP_ENV,
            database: "ok",
            migrations: { latest_applied: latestApplied, expected: expectedMigration, up_to_date: ready },
          };
          readyProbeCache.set(readyCacheKey, {
            body,
            status: ready ? 200 : 503,
            expiresAt: Date.now() + (ready ? 30_000 : 5_000),
          });
          return earlyResponse(
            { ...body, timestamp: new Date().toISOString() },
            ready ? 200 : 503
          );
        } finally {
          await probe.end().catch(() => {});
        }
      } catch {
        return earlyResponse(
          {
            status: "not_ready",
            service: "stackmate-api",
            environment: env.APP_ENV,
            database: "unavailable",
            migrations: { latest_applied: null, expected: expectedMigration, up_to_date: false },
            timestamp: new Date().toISOString(),
          },
          503
        );
      }
    }
    if (earlyMethod === "GET" && earlyPathname === "/api/v1/health") {
      return earlyResponse({
        status: "ok",
        service: "stackmate-api",
        environment: env.APP_ENV,
        default_currency: env.DEFAULT_CURRENCY,
        default_timezone: env.DEFAULT_TIMEZONE,
        hyperdrive: {
          uncached_binding_configured: Boolean(env.HYPERDRIVE_NO_CACHE?.connectionString),
          cached_binding_configured: Boolean(env.HYPERDRIVE_CACHED?.connectionString),
        },
        timestamp: new Date().toISOString(),
      });
    }
    if (earlyMethod === "GET" && earlyPathname === "/api/v1/setup-status") {
      try {
        let provisioned: boolean;
        if (!storeFactory && injectedStore) {
          provisioned = await isSuperAdminProvisioned(injectedStore);
        } else {
          const { Client } = await import("pg");
          const probe = new Client({
            connectionString: env.HYPERDRIVE_NO_CACHE.connectionString,
            // Database wake-up (live 2026-12-08): bound the connect
            // wait at 10s so a waking database is not failed fast.
            connectionTimeoutMillis: 10_000,
            query_timeout: 10_000,
          });
          try {
            await probe.connect();
            const res = await probe.query(
              "SELECT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.key = 'super_admin') AS provisioned"
            );
            provisioned = res.rows[0]?.provisioned === true;
          } finally {
            await probe.end().catch(() => {});
          }
        }
        return earlyResponse({ setup_required: !provisioned });
      } catch {
        // Fall through to the normal Hono path below.
      }
    }

    // Hono path: the middleware chain owns the request-store lifecycle
    // (open lazily, close in requestStore's finally), so this handler
    // never closes the store itself — no double-close.
    // NOTE: ctx is NOT forwarded to Hono's fetch — no route or
    // middleware uses c.executionCtx / waitUntil, and Hono's
    // ExecutionContext requires a `props` field our minimal
    // WorkerExecutionContext does not carry. The fetch signature
    // still accepts ctx for contract compatibility.
    const honoApp = buildHonoApp(env);
    return honoApp.fetch(request, env);
  }

  /**
   * Cron entrypoint: does NOT go through Hono (not an HTTP request).
   * Resolves env + store, runs the scheduled jobs, closes a
   * factory-created store in `finally` (the await is load-bearing —
   * see scheduled.ts).
   */
  async function handleScheduled(
    event: { cron?: string; scheduledTime?: number },
    rawEnv?: Partial<StackMateBindings>,
    ctx?: WorkerExecutionContext
  ): Promise<ScheduledJobResult> {
    const env = resolveRuntimeConfig(rawEnv);
    // Self-throttle BEFORE store creation: a drifted every-minute
    // deployed trigger must cost zero Hyperdrive queries on
    // off-schedule ticks (see cronTickAllowed in scheduled.ts).
    if (!cronTickAllowed(env.APP_ENV, event)) {
      return { claimed: 0, delivered: 0, simulated: 0, skipped: 0, retrying: 0, dead_lettered: 0 };
    }
    const store = await resolveRequestStore(env, ctx, { cron: true });
    try {
      return await runScheduledJobs(store, env, event);
    } finally {
      if (storeFactory) await closeRequestStore(store);
    }
  }

  return {
    store: injectedStore ?? null,
    fetch: fetchHandler,
    scheduled: handleScheduled,
  };
}
