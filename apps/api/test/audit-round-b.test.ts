/**
 * Audit fix ROUND B (API/auth/integrations) — failing-first regression tests.
 */
import { describe, it, beforeAll, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import { createStackMateApp } from "../src/app.ts";
import { resolveRuntimeConfig } from "../src/env.ts";
import { isTargetedOnlyRoute } from "../src/platform/db/targeted-routes.ts";
import { isSecretColumn } from "../src/modules/backups/dump.ts";
import { nextBackupRunAt, isBackupScheduleDue } from "../src/modules/backups/service.ts";
import { tryAcquireCronLease } from "../src/platform/cron-lease.ts";
import {
  assertHostnameResolvesToPublicIp,
  fetchWithSsrfCheckedRedirects,
  processTransactionalOutboxBatch,
} from "../src/modules/webhooks/service.ts";
import { authenticateSignedServerRequest } from "../src/modules/integrations/service.ts";
import { encryptSecretAtRest, signCanonicalServerRequest } from "../src/platform/crypto/index.ts";
import { seedCustomer, seedOrder, seedPaymentMethod, seedProduct, SUPER_ACTOR } from "./customer-order-helpers.ts";
import { approvePaymentSubmissionByStaff } from "../src/modules/payments/service.ts";

const SETUP = "round-b-setup-token-at-least-32-chars!!";
let store: StackMateDataStore;
let app: ReturnType<typeof createStackMateApp>;
let env: ReturnType<typeof resolveRuntimeConfig>;
let superCookie = "";
let blindCookie = ""; // products.read only

async function req(path: string, opts: { method?: string; body?: unknown; rawBody?: string; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers = new Headers(opts.headers ?? {});
  if (opts.body !== undefined || opts.rawBody !== undefined) headers.set("Content-Type", "application/json");
  if (opts.cookie) headers.set("Cookie", opts.cookie);
  const res = await app.fetch(new Request(`http://localhost:8787${path}`, {
    method: opts.method ?? "GET", headers,
    ...(opts.rawBody !== undefined || opts.body !== undefined ? { body: opts.rawBody ?? JSON.stringify(opts.body) } : {}),
  }), env);
  const text = await res.text();
  let body: any = text; try { body = JSON.parse(text); } catch {}
  return { status: res.status, body, headers: res.headers };
}
async function signIn(email: string, password: string) {
  const r = await req("/api/auth/sign-in", { method: "POST", body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const pair = r.headers.getSetCookie().find((c) => c.startsWith("stackmate_session="));
  assert.ok(pair); return pair!.split(";")[0]!;
}

beforeAll(async () => {
  store = new StackMateDataStore();
  env = resolveRuntimeConfig({ APP_ENV: "test", SETUP_TOKEN: SETUP });
  app = createStackMateApp(store);
  const boot = await req("/api/auth/bootstrap-super-admin", { method: "POST", body: { name: "RB Admin", email: "rb@stackmate.local", password: "RoundBPass123!", setupToken: SETUP } });
  assert.equal(boot.status, 201, JSON.stringify(boot.body));
  superCookie = await signIn("rb@stackmate.local", "RoundBPass123!");
  const role = await req("/api/v1/admin/roles", { method: "POST", cookie: superCookie, body: { key: "rb_blind", name: "RB Blind", permissions: ["products.read"] } });
  assert.ok([200, 201].includes(role.status), JSON.stringify(role.body));
  const user = await req("/api/v1/admin/users", { method: "POST", cookie: superCookie, body: { name: "Blind", email: "blind@stackmate.local", password: "BlindPass123!", role_keys: ["rb_blind"] } });
  assert.equal(user.status, 201, JSON.stringify(user.body));
  store.state.users.find((u) => u.id === user.body.data.user.id)!.email_verified = true;
  blindCookie = await signIn("blind@stackmate.local", "BlindPass123!");
});
afterEach(() => vi.restoreAllMocks());

describe("API H2/M5 body shape + multipart", () => {
  it("sign-in/bootstrap non-string fields -> 422 not 500", async () => {
    assert.equal((await req("/api/auth/sign-in", { method: "POST", body: { email: 123, password: "x" } })).status, 422);
    assert.equal((await req("/api/auth/sign-in", { method: "POST", rawBody: "null" })).status, 422);
    assert.equal((await req("/api/auth/sign-in", { method: "POST", rawBody: "[1]" })).status, 422);
    const b = await req("/api/auth/bootstrap-super-admin", { method: "POST", body: { name: 5, email: "a@b.co", password: "Password123!", setupToken: SETUP } });
    assert.equal(b.status, 422, JSON.stringify(b.body));
  });
  it("lenient settings bodies wrong types -> 422", async () => {
    for (const [path, method, body] of [
      ["/api/v1/admin/general-settings", "PUT", { app_name: 42 }],
      ["/api/v1/admin/auth-config/oauth", "PUT", { provider: "google", enabled: true, client_id: 42 }],
      ["/api/v1/admin/auth-config/smtp", "PUT", { host: 42 }],
      ["/api/v1/admin/auth-config/smtp/test", "POST", { to: 42 }],
      ["/api/v1/admin/storage-settings", "PUT", { driver: "local", local_path: 42 }],
      ["/api/v1/admin/reminder-settings", "PUT", { due_offsets_days: "x" }],
      ["/api/v1/admin/backups/settings", "PUT", { enabled: "yes" }],
      ["/api/v1/admin/media/some-id", "PATCH", { tags: "x" }],
    ] as const) {
      const r = await req(path, { method, cookie: superCookie, body });
      assert.equal(r.status, 422, `${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    }
    const arr = await req("/api/v1/admin/general-settings", { method: "PUT", cookie: superCookie, rawBody: "[1,2]" });
    assert.equal(arr.status, 422);
  });
  it("malformed multipart -> 400 not 500", async () => {
    const r = await req("/api/v1/admin/me/avatar", { method: "POST", cookie: superCookie, rawBody: "not-multipart", headers: { "Content-Type": "multipart/form-data; boundary=zzz" } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
  });
});

describe("API M1/M2/M3", () => {
  it("targeted allowlist is method-aware", () => {
    assert.ok(isTargetedOnlyRoute("/api/v1/admin/products", "GET"));
    assert.equal(isTargetedOnlyRoute("/api/v1/admin/products", "POST"), null);
    assert.ok(isTargetedOnlyRoute("/api/v1/licenses/validate", "POST"));
    assert.equal(isTargetedOnlyRoute("/api/v1/licenses/validate", "GET"), null);
  });
  it("invalid sort/filter -> 422; licenses expires_at sort honoured", async () => {
    assert.equal((await req("/api/v1/admin/orders?sort=bogus:asc", { cookie: superCookie })).status, 422);
    assert.equal((await req("/api/v1/admin/orders?payment_status=bogus", { cookie: superCookie })).status, 422);
    assert.equal((await req("/api/v1/admin/licenses?sort=expires_at:asc", { cookie: superCookie })).status, 200);
    assert.equal((await req("/api/v1/admin/licenses?expiring_within_days=abc", { cookie: superCookie })).status, 422);
  });
  it("GraphQL: alias/complexity cap, body cap, standard envelope on 401, panels gated", async () => {
    const unauth = await req("/api/v1/graphql", { method: "POST", body: { query: "{ dashboardKpis { total_products } }" } });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.error?.code, "UNAUTHORIZED"); // standard contracts envelope
    assert.ok(unauth.body.error?.code && unauth.body.error?.request_id, JSON.stringify(unauth.body));
    const aliases = Array.from({ length: 30 }, (_, i) => `a${i}: dashboardKpis { total_products }`).join(" ");
    const r = await req("/api/v1/graphql", { method: "POST", cookie: superCookie, body: { query: `{ ${aliases} }` } });
    assert.ok(r.status >= 400, `alias bomb -> ${r.status}`);
    const big = await req("/api/v1/graphql", { method: "POST", cookie: superCookie, rawBody: JSON.stringify({ query: `{ dashboardKpis { total_products } } #${"x".repeat(200_000)}` }) });
    assert.equal(big.status, 413, `big -> ${big.status}`);
    const blind = await req("/api/v1/graphql", { method: "POST", cookie: blindCookie, body: { query: "{ dashboardKpis { total_customers panels { recent_orders { id } pending_submissions { id } expiring_licenses { id } } } }" } });
    assert.equal(blind.status, 200, JSON.stringify(blind.body));
    const k = blind.body.data.dashboardKpis;
    assert.equal(k.total_customers, null);
    assert.deepEqual(k.panels.recent_orders, []);
    assert.deepEqual(k.panels.pending_submissions, []);
    assert.deepEqual(k.panels.expiring_licenses, []);
  });
  it("GraphQL CSRF: cross-origin cookie POST blocked", async () => {
    const r = await req("/api/v1/graphql", { method: "POST", cookie: superCookie, headers: { Origin: "https://evil.example" }, body: { query: "{ dashboardKpis { total_products } }" } });
    assert.equal(r.status, 403, JSON.stringify(r.body));
  });
  it("overview panels gated for products.read-only caller", async () => {
    const r = await req("/api/v1/admin/analytics/overview", { cookie: blindCookie });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.total_customers, null);
    assert.deepEqual(r.body.data.panels.recent_orders, []);
    assert.deepEqual(r.body.data.panels.pending_submissions, []);
    assert.deepEqual(r.body.data.panels.expiring_licenses, []);
  });
});

describe("AUTH env/backup/avatar/website", () => {
  it("APP_ENV validated + secret min lengths", () => {
    assert.throws(() => resolveRuntimeConfig({ APP_ENV: "prod" as never }));
    const base = { APP_ENV: "staging" as const, APP_URL: "https://a.example.com", API_URL: "https://api.example.com", BETTER_AUTH_URL: "https://api.example.com", TRUSTED_ORIGINS: "https://a.example.com", DATABASE_URL: "postgres://x/y" };
    assert.throws(() => resolveRuntimeConfig({ ...base, BETTER_AUTH_SECRET: "x".repeat(32), ENCRYPTION_KEY_V1: "x".repeat(32), LICENSE_VERIFIER_SECRET: "short", CHECKOUT_TOKEN_SECRET: "x".repeat(32) }));
    assert.throws(() => resolveRuntimeConfig({ ...base, BETTER_AUTH_SECRET: "x".repeat(32), ENCRYPTION_KEY_V1: "x".repeat(32), LICENSE_VERIFIER_SECRET: "x".repeat(32), CHECKOUT_TOKEN_SECRET: "short" }));
  });
  it("backup redaction covers encrypted_private_jwk", () => {
    assert.equal(isSecretColumn("signing_keys", "encrypted_private_jwk"), true);
    assert.equal(isSecretColumn("signing_keys", "public_jwk"), false);
  });
  it("avatar IDOR: cannot claim another user's avatar key", async () => {
    const r = await req("/api/v1/admin/me", { method: "PATCH", cookie: superCookie, body: { avatar_url: `avatars/${randomUUID()}/x.png` } });
    assert.ok([403, 422].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`);
  });
  it("customer website scheme validation", async () => {
    const r = await req("/api/v1/admin/customers", { method: "POST", cookie: superCookie, body: { name: "Web Test", email: `web-${randomUUID().slice(0, 8)}@example.com`, website: "javascript:alert(1)" } });
    assert.equal(r.status, 422, JSON.stringify(r.body));
  });
});

describe("INTEGRATIONS cron/ssrf/redirect/backup-next", () => {
  it("cron lease fail-closed on missing table", async () => {
    const db = { execute: async () => { const e: any = new Error("missing"); e.code = "42P01"; throw e; } };
    assert.equal(await tryAcquireCronLease(db as never, "job"), false);
  });
  it("SSRF CNAME answers filtered to A/AAAA", async () => {
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify({
      Answer: String(url).includes("type=A")
        ? [{ data: "target.example.net.", type: 5 }, { data: "93.184.216.34", type: 1 }]
        : [{ data: "target.example.net.", type: 5 }],
    }), { status: 200, headers: { "Content-Type": "application/dns-json" } }));
    await assertHostnameResolvesToPublicIp("hooks.example.com");
  });
  it("webhook redirect: no cross-origin re-POST of signed body", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      calls.push({ url: String(url), method: init?.method });
      if (String(url).includes("cloudflare-dns")) return new Response(JSON.stringify({ Answer: [{ data: "93.184.216.34", type: 1 }] }), { status: 200 });
      return new Response(null, { status: 302, headers: { Location: "https://other.example.net/hook" } });
    });
    const res = await fetchWithSsrfCheckedRedirects("https://hooks.example.com/hook", { method: "POST", body: "{}", headers: { "X-StackMate-Signature": "sig" } });
    assert.equal(res.status, 302);
    assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  });
  it("backup next-run shows now when a slot was missed (due)", () => {
    const s = { enabled: true, schedule_mode: "daily" as const, interval_minutes: 60, frequency: "daily" as const, time_of_day: "03:00", weekday: 1, last_scheduled_run_at: "2026-12-01T00:00:00.000Z" };
    const now = new Date("2026-12-08T10:00:00.000Z");
    assert.equal(isBackupScheduleDue(s, now), true);
    assert.equal(nextBackupRunAt(s, now), now.toISOString());
  });
});

describe("INTEGRATIONS credential expiry + signature-before-scope", () => {
  it("expired credential rejected; scope error only after valid signature", async () => {
    const s2 = new StackMateDataStore();
    const siteId = randomUUID(); const credId = randomUUID();
    const secret = "site-secret-value";
    s2.state.integrated_sites.push({ id: siteId, site_key: "sitekey1", name: "S", status: "active", domains: [] } as never);
    s2.state.site_credentials.push({
      id: credId, integrated_site_id: siteId, key_id: "key1", credential_type: "hmac_shared_secret",
      secret_hash: null, secret_ciphertext: encryptSecretAtRest(secret, env.ENCRYPTION_KEY_V1, "v3", `site_credentials:${credId}`),
      public_key_material: null, encryption_key_version: "v3", scopes: ["orders.read"], status: "active",
      created_at: new Date().toISOString(), expires_at: new Date(Date.now() - 1000).toISOString(), revoked_at: null, last_used_at: null,
    } as never);
    const nowSec = Math.floor(Date.now() / 1000);
    const signed = signCanonicalServerRequest({ keyId: "key1", timestampUnixSeconds: nowSec, nonce: "nonce-12345", method: "GET", host: "api.example.com", rawPathAndQuery: "/x", rawBody: "" }, secret);
    const input = { siteKey: "sitekey1", requiredScope: "orders.write", keyIdHeader: "key1", timestampHeader: String(nowSec), nonceHeader: "nonce-12345", contentSha256Header: signed.contentSha256Header, signatureHeader: signed.signatureHeader, method: "GET", host: "api.example.com", rawPathAndQuery: "/x", rawBody: "", encryptionKey: env.ENCRYPTION_KEY_V1, nowUnixSeconds: nowSec };
    // Expired -> 401 (not scope 403)
    await assert.rejects(authenticateSignedServerRequest(s2, input), (e: any) => e.statusCode === 401);
    // Unexpired + bad signature + missing scope -> signature error, not scope leak
    (s2.state.site_credentials[0] as any).expires_at = null;
    await assert.rejects(authenticateSignedServerRequest(s2, { ...input, signatureHeader: "STACKMATE-HMAC-SHA256-V1 bogus" }),
      (e: any) => !String(e.message).includes("scope"));
  });
});

describe("INTEGRATIONS outbox per-endpoint + CAPI rejected terminal", () => {
  it("endpoint success recorded before retry; retry skips delivered endpoint", async () => {
    const s2 = new StackMateDataStore();
    const evId = randomUUID();
    for (const [i, url] of ["https://a.example.com/h", "https://b.example.com/h"].entries()) {
      const epId = randomUUID();
      s2.state.webhook_endpoints.push({ id: epId, name: `ep${i}`, url, subscribed_events: ["order.created"], status: "active", secret_ciphertext: encryptSecretAtRest("whsec", env.ENCRYPTION_KEY_V1, "v3", `webhook_endpoints:${epId}`), secret_key_id: "k1", created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as never);
    }
    s2.state.outbox_events.push({ id: evId, event_key: "k", aggregate_type: "order", aggregate_id: randomUUID(), event_type: "order.created", payload: {}, status: "pending", attempt_count: 0, available_at: new Date(Date.now() - 1000).toISOString(), locked_until: null, locked_by: null, last_error_code: null, created_at: new Date().toISOString(), processed_at: null } as never);
    const seen: string[] = [];
    let bFails = true;
    const transport = async ({ url }: { url: string }) => { seen.push(url); return { status: url.includes("b.") && bFails ? 500 : 200 }; };
    const r1 = await processTransactionalOutboxBatch(s2, { encryptionKey: env.ENCRYPTION_KEY_V1, transport, allowHttpLocal: true });
    assert.equal(r1.retrying, 1);
    assert.equal(s2.state.webhook_deliveries.filter((d) => d.status === "delivered").length, 1, "first endpoint success persisted");
    (s2.state.outbox_events[0] as any).available_at = new Date(Date.now() - 1000).toISOString();
    bFails = false; seen.length = 0;
    const r2 = await processTransactionalOutboxBatch(s2, { encryptionKey: env.ENCRYPTION_KEY_V1, transport, allowHttpLocal: true });
    assert.equal(r2.delivered, 1);
    assert.deepEqual(seen, ["https://b.example.com/h"], "delivered endpoint not re-sent");
  });
  it("CAPI rejected is terminal dead-letter, not retrying", async () => {
    const s2 = new StackMateDataStore();
    const trackId = randomUUID();
    s2.state.tracking_events.push({ id: trackId, integrated_site_id: randomUUID(), event_name: "Purchase", event_id: "e1", status: "pending", delivery_attempts: 0 } as never);
    s2.state.outbox_events.push({ id: randomUUID(), event_key: "k", aggregate_type: "tracking", aggregate_id: trackId, event_type: "tracking.meta_capi.dispatch", payload: { tracking_event_id: trackId }, status: "pending", attempt_count: 0, available_at: new Date(Date.now() - 1000).toISOString(), locked_until: null, locked_by: null, last_error_code: null, created_at: new Date().toISOString(), processed_at: null } as never);
    const r = await processTransactionalOutboxBatch(s2, { encryptionKey: env.ENCRYPTION_KEY_V1, transport: async () => ({ status: 200 }), capiDeliver: async () => ({ delivered: false, status: "rejected", diagnostics: {}, error: " (HTTP 400: bad)" }) as never });
    assert.equal(r.dead_lettered, 1, JSON.stringify(r));
    assert.equal(r.retrying, 0);
  });
});

describe("approval re-check cancelled order", () => {
  it("approve on cancelled order -> 409", async () => {
    const s2 = new StackMateDataStore();
    const product = seedProduct(s2.state);
    const customer = seedCustomer(s2.state);
    const method = seedPaymentMethod(s2.state);
    const order = seedOrder(s2.state, customer.id, product, { total_minor: 10000 });
    (s2.state.orders.find((o) => o.id === order.id) as any).status = "cancelled";
    const subId = randomUUID();
    s2.state.payment_submissions.push({ id: subId, order_id: order.id, customer_id: customer.id, payment_method_id: method.id, installment_id: null, amount_minor: 10000, currency_code: "BDT", sender_name: null, sender_phone: null, sender_bank_name: null, sender_account_reference: null, transfer_rail_key: null, transaction_reference: "REF1", normalized_transaction_reference: "REF1", payment_date: null, proof_asset_id: null, duplicate_risk_Warning: false, status: "submitted", customer_note: null, submitted_at: new Date().toISOString(), reviewed_at: null, reviewed_by_user_id: null } as never);
    await assert.rejects(
      approvePaymentSubmissionByStaff(s2, SUPER_ACTOR, subId, { verified_amount_minor: 10000, currency_code: "BDT", verification_reference: "REF1" }, { licenseVerifierSecret: "s", requestId: "t" }),
      (e: any) => e.statusCode === 409);
  });
});

import { redactJsonbSecrets } from "../src/modules/backups/dump.ts";
import { encodeHeaderText, sanitizeAddress, sanitizeHeaderValue } from "../src/modules/email/smtp-client.ts";
import { runIdempotentCommandWithStore } from "../src/shared/idempotency.ts";

describe("Round B units: jsonb redaction, SMTP headers, idempotency", () => {
  it("jsonb secret scan redacts nested secret keys, keeps public data", () => {
    const out = JSON.parse(redactJsonbSecrets(JSON.stringify({
      name: "x", encrypted_private_jwk: "SECRET", nested: { access_token: "T", keep: 1 },
      list: [{ password: "p", ok: true }],
    })));
    assert.equal(out.encrypted_private_jwk, null);
    assert.equal(out.nested.access_token, null);
    assert.equal(out.nested.keep, 1);
    assert.equal(out.list[0].password, null);
    assert.equal(out.list[0].ok, true);
    assert.equal(redactJsonbSecrets("not json"), "not json");
  });

  it("SMTP: CRLF stripped, non-ASCII RFC2047, address sanitized", () => {
    assert.equal(sanitizeHeaderValue("Hi\r\nBcc: evil@x.com"), "Hi Bcc: evil@x.com");
    const enc = encodeHeaderText("পেমেন্ট সফল");
    assert.match(enc, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);
    assert.equal(encodeHeaderText("Plain subject"), "Plain subject");
    assert.equal(sanitizeAddress("a@b.com\r\nRCPT TO:<evil@x.com>"), "a@b.comRCPTTO:evil@x.com");
  });

  it("idempotency: canonical hash, actor-bound, expiry + stale-processing recovery", async () => {
    const s = new StackMateDataStore();
    let calls = 0;
    const run = (actor: string, payload: unknown) => runIdempotentCommandWithStore(s, {
      scope: "test_scope", actorId: actor, key: "key-12345", payload, statusCode: 200,
      fn: async () => { calls += 1; return { calls }; },
    });
    const a = await run("actor-1", { x: 1, y: 2 });
    const b = await run("actor-1", { y: 2, x: 1 }); // canonical: same hash, replay
    assert.equal(calls, 1);
    assert.deepEqual(b.body, a.body);
    await run("actor-2", { x: 1, y: 2 }); // different actor: separate scope
    assert.equal(calls, 2);
    // Expired record is reclaimed and re-executes.
    const rec = s.state.idempotency_records.find((r) => r.scope_key.includes("actor-1"))!;
    rec.expires_at = new Date(Date.now() - 1000).toISOString();
    await run("actor-1", { x: 1, y: 2 });
    assert.equal(calls, 3);
    // Stale processing lease is recovered.
    const rec2 = s.state.idempotency_records.find((r) => r.scope_key.includes("actor-1"))!;
    rec2.status = "processing";
    rec2.created_at = new Date(Date.now() - 10 * 60_000).toISOString();
    await run("actor-1", { x: 1, y: 2 });
    assert.equal(calls, 4);
  });
});
