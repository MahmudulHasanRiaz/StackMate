/**
 * Dashboard stream — `GET /api/v1/admin/analytics/dashboard-stream`
 * (streaming + skeleton round, 2026-12-08).
 *
 * Route-level tests through the Hono app (in-memory store, no Postgres):
 * the response is a real stream (ReadableStream body, NDJSON
 * content-type, no Content-Length), the three events arrive in order
 * totals → series → panels, each event is valid JSON, and the payloads
 * are exactly the two existing endpoints' payloads (one request pays
 * the store load once instead of two). Auth + validation failures are
 * normal JSON errors, never a half-emitted stream.
 *
 * "One store load" is asserted behaviourally: a single request yields
 * all three sections, and the totals/series/panels payloads deep-equal
 * the GET overview / GET dashboard responses for the same query. The
 * in-memory harness injects the store (no Drizzle load to count); the
 * handler reads `c.var.store` — opened once per request by the
 * requestStore middleware — and computes every section from that
 * already-loaded state before returning.
 */
import { describe, it, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import {
  seedCustomer,
  seedOrder,
  seedPaymentMethod,
  seedProduct,
  seedSubscription,
} from "./customer-order-helpers.ts";
import { createStackMateApp } from "../src/app.ts";
import { resolveRuntimeConfig } from "../src/env.ts";

const DAY = "2026-11-03T10:00:00.000Z";

describe("dashboard stream — route (Hono, in-memory store)", () => {
  const TEST_SETUP_TOKEN =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  let store: StackMateDataStore;
  let app: ReturnType<typeof createStackMateApp>;
  let env: ReturnType<typeof resolveRuntimeConfig>;
  let superCookie = "";

  async function apiRequest(
    path: string,
    options: { method?: string; body?: unknown; cookie?: string } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const headers = new Headers();
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    if (options.cookie) headers.set("Cookie", options.cookie);
    const init: RequestInit = { method: options.method ?? "GET", headers };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    const res = await app.fetch(new Request(`http://localhost:8787${path}`, init), env);
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body, headers: res.headers };
  }

  function sessionCookieFromHeaders(resHeaders: Headers): string {
    const setCookies =
      typeof resHeaders.getSetCookie === "function" ? resHeaders.getSetCookie() : [];
    const pair = setCookies.find((c) => c.startsWith("stackmate_session="));
    assert.ok(pair, "sign-in must set a stackmate_session cookie");
    return pair!.split(";")[0]!;
  }

  /** Fetch the stream and parse NDJSON incrementally, chunk by chunk. */
  async function fetchStream(path: string): Promise<{
    status: number;
    headers: Headers;
    events: Array<{ event: string; data: unknown }>;
    chunks: number;
  }> {
    const res = await app.fetch(
      new Request(`http://localhost:8787${path}`, {
        headers: { Cookie: superCookie },
      }),
      env,
    );
    assert.ok(
      res.body instanceof ReadableStream,
      "stream response body must be a ReadableStream",
    );
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: Array<{ event: string; data: unknown }> = [];
    let chunks = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks += 1;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          events.push(JSON.parse(line) as { event: string; data: unknown });
        }
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      events.push(JSON.parse(buffer) as { event: string; data: unknown });
    }
    return { status: res.status, headers: res.headers, events, chunks };
  }

  beforeAll(async () => {
    store = new StackMateDataStore();
    env = resolveRuntimeConfig({ APP_ENV: "test", SETUP_TOKEN: TEST_SETUP_TOKEN });
    app = createStackMateApp(store);
    const boot = await apiRequest("/api/auth/bootstrap-super-admin", {
      method: "POST",
      body: {
        name: "Stream Admin",
        email: "stream-admin@stackmate.local",
        password: "StreamSuperPass123!",
        setupToken: TEST_SETUP_TOKEN,
      },
    });
    assert.equal(boot.status, 201, JSON.stringify(boot.body));
    const signin = await apiRequest("/api/auth/sign-in", {
      method: "POST",
      body: { email: "stream-admin@stackmate.local", password: "StreamSuperPass123!" },
    });
    assert.equal(signin.status, 200, JSON.stringify(signin.body));
    superCookie = sessionCookieFromHeaders(signin.headers);

    const s = store.state;
    const product = seedProduct(s, { name: "Alpha Product", code: "ALPHA" });
    const customer = seedCustomer(s, { name: "Customer One" });
    const method = seedPaymentMethod(s);
    seedOrder(s, customer.id, product, {
      payment_status: "paid",
      created_at: DAY,
      completed_at: DAY,
      total_minor: 100000,
      subtotal_minor: 100000,
      source: "admin",
      payment_method_id: method.id,
    });
    seedSubscription(s, {
      customer_id: customer.id,
      product_id: product.id,
      status: "active",
      next_renewal_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      unit_amount_minor: 100000,
    });
  });

  it("streams totals → series → panels as NDJSON, one request", async () => {
    const { status, headers, events, chunks } = await fetchStream(
      "/api/v1/admin/analytics/dashboard-stream",
    );
    assert.equal(status, 200);
    assert.match(
      headers.get("content-type") ?? "",
      /application\/x-ndjson/,
      "content-type must be NDJSON",
    );
    assert.equal(headers.get("content-length"), null, "streams carry no Content-Length");
    assert.ok(chunks >= 1, "body must arrive as stream chunks");
    assert.deepEqual(
      events.map((e) => e.event),
      ["totals", "series", "panels"],
      "events must arrive in order totals → series → panels",
    );

    // Same request's sections equal the two existing endpoints.
    const overview = await apiRequest("/api/v1/admin/analytics/overview", {
      cookie: superCookie,
    });
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    const dashboard = await apiRequest("/api/v1/admin/analytics/dashboard", {
      cookie: superCookie,
    });
    assert.equal(dashboard.status, 200, JSON.stringify(dashboard.body));

    const totals = events[0]!.data as Record<string, unknown>;
    const series = events[1]!.data as Record<string, unknown>;
    const panels = events[2]!.data as Record<string, unknown>;
    const { panels: overviewPanels, ...overviewTotals } = overview.body.data as Record<
      string,
      unknown
    >;
    assert.deepEqual(totals, overviewTotals, "totals must equal the overview minus panels");
    assert.deepEqual(series, dashboard.body.data, "series must equal the dashboard payload");
    assert.deepEqual(panels, overviewPanels, "panels must equal the overview panels");
    assert.equal(totals.verified_revenue_minor, 100000);
    assert.equal(totals.total_customers, 1);
    assert.equal(
      (series.totals as Record<string, unknown>).verified_revenue_minor,
      100000,
    );
    assert.equal(
      (panels.recent_orders as unknown[]).length,
      1,
      "panels carry the recent order",
    );
  });

  it("stream honours range + filters like the dashboard endpoint", async () => {
    const productId = store.state.products[0]!.id;
    const { status, events } = await fetchStream(
      `/api/v1/admin/analytics/dashboard-stream?from=2026-11-01&to=2026-11-30&productId=${productId}`,
    );
    assert.equal(status, 200);
    assert.deepEqual(events.map((e) => e.event), ["totals", "series", "panels"]);
    const totals = events[0]!.data as Record<string, unknown>;
    assert.deepEqual(totals.range, { from: "2026-11-01", to: "2026-11-30" });
    const series = events[1]!.data as Record<string, unknown>;
    assert.equal(
      (series.revenue_series as unknown[]).length,
      30,
      "bounded range → 30 daily buckets",
    );
    assert.equal(
      (series.filters as Record<string, unknown>).product_id,
      productId,
    );
  });

  it("unauthenticated → 401 JSON, not a stream", async () => {
    const res = await app.fetch(
      new Request("http://localhost:8787/api/v1/admin/analytics/dashboard-stream"),
      env,
    );
    assert.equal(res.status, 401);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /x-ndjson/);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(typeof body.error?.code, "string");
  });

  it("invalid filter → 400 JSON, never a half-emitted stream", async () => {
    const res = await app.fetch(
      new Request(
        "http://localhost:8787/api/v1/admin/analytics/dashboard-stream?productId=does-not-exist",
        { headers: { Cookie: superCookie } },
      ),
      env,
    );
    assert.equal(res.status, 400);
    assert.doesNotMatch(res.headers.get("content-type") ?? "", /x-ndjson/);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, "VALIDATION_ERROR");
  });
});
