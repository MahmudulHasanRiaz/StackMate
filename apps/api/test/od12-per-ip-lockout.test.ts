/**
 * OD-12: sign-in lockout is per (account, IP), not per account.
 *
 * The lockout key is `signin-fail:<sha256(email)>:<sha256(ip)>`,
 * threshold 10 failures, window 15 minutes, 429
 * `RATE_LIMIT_EXCEEDED` when tripped. The client IP comes from
 * `getClientIp` (`cf-connecting-ip` is authoritative in tests).
 *
 * Covers, through the real Hono app (same harness pattern as
 * api-core-batch.test.ts — in-memory store only, no Postgres):
 *  1. Same-IP attacker is locked out (10x401, 11th 429, correct
 *     password from the same IP still 429).
 *  2. Different-IP legitimate user is unaffected while IP-A is
 *     locked (correct password from IP-B is 200) — the core of
 *     OD-12.
 *  3. Buckets are per (account, IP), not global: with IP-A locked,
 *     10 failures from IP-B are still 401 and the 11th from IP-B
 *     is 429 — IP-B accumulated its own bucket.
 *  4. Lockout expiry at the store bucket mechanism (15 minutes
 *     cannot be waited out — a short window + a real wait proves
 *     the bucket expires), and a successful sign-in clears ONLY
 *     that (account, IP) bucket.
 *
 * Tests run in file order and share lockout state (buckets persist
 * across tests in the file): test 2 depends on test 1's lockout.
 * Every test case uses a FRESH user email so no bucket is shared
 * between cases. The generic `auth:<ip>` 60/min bucket also
 * applies to /api/auth/*, so each IP stays well under 60
 * sign-in requests in total (IP-A ~39, IP-B ~25).
 */
import { describe, it, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createStackMateApp } from "../src/app.ts";
import { resolveRuntimeConfig } from "../src/env.ts";
import { StackMateDataStore } from "../src/platform/db/store.ts";

const TEST_SETUP_TOKEN =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// TEST-NET-1 documentation addresses — never real clients.
const IP_A = "203.0.113.10";
const IP_B = "203.0.113.20";

const USER_A_EMAIL = "od12-user-a@stackmate.local";
const USER_A_PASSWORD = "Od12UserAPass123!";
const USER_B_EMAIL = "od12-user-b@stackmate.local";
const USER_B_PASSWORD = "Od12UserBPass123!";
const USER_C_EMAIL = "od12-user-c@stackmate.local";
const USER_C_PASSWORD = "Od12UserCPass123!";
const WRONG_PASSWORD = "WrongPassword123!";

const LOCKOUT_MAX = 10;
const LOCKOUT_WINDOW_MS = 15 * 60_000;

/** The OD-12 lockout key for one (account, IP) pair. */
function lockoutKey(email: string, ip: string): string {
  const emailHash = createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex");
  const ipHash = createHash("sha256").update(ip, "utf8").digest("hex");
  return `signin-fail:${emailHash}:${ipHash}`;
}

describe("OD-12: per-(account, IP) sign-in lockout", () => {
  let store: StackMateDataStore;
  let app: ReturnType<typeof createStackMateApp>;
  let env: ReturnType<typeof resolveRuntimeConfig>;
  let superCookie = "";

  async function apiRequest(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      cookie?: string;
      headers?: Record<string, string>;
    } = {}
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const headers = new Headers();
    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    if (options.cookie) headers.set("Cookie", options.cookie);
    for (const [k, v] of Object.entries(options.headers ?? {})) headers.set(k, v);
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

  /** One sign-in attempt from one IP (cf-connecting-ip is authoritative). */
  async function signInAttempt(email: string, password: string, ip: string) {
    return apiRequest("/api/auth/sign-in", {
      method: "POST",
      headers: { "cf-connecting-ip": ip },
      body: { email, password },
    });
  }

  async function createUser(name: string, email: string, password: string): Promise<void> {
    const res = await apiRequest("/api/v1/admin/users", {
      method: "POST",
      cookie: superCookie,
      body: { name, email, password, role_keys: ["read_only"] },
    });
    assert.equal(res.status, 201, `create user ${email}: ${JSON.stringify(res.body)}`);
    // OD-06: admin-created staff start UNVERIFIED and cannot sign in
    // until they click the verification link. The fixture marks them
    // verified directly in the in-memory store — as if they had
    // clicked the link — so the lockout behaviour itself is what is
    // under test here, not the verification flow.
    markEmailVerified(email);
  }

  function markEmailVerified(email: string): void {
    const user = store.state.users.find((u) => u.email === email);
    assert.ok(user, `created user ${email} must exist in the store`);
    user.email_verified = true;
  }

  beforeAll(async () => {
    store = new StackMateDataStore();
    env = resolveRuntimeConfig({ APP_ENV: "test", SETUP_TOKEN: TEST_SETUP_TOKEN });
    app = createStackMateApp(store);
    const boot = await apiRequest("/api/auth/bootstrap-super-admin", {
      method: "POST",
      body: {
        name: "OD-12 Super Admin",
        email: "od12-admin@stackmate.local",
        password: "Od12SuperPass123!",
        setupToken: TEST_SETUP_TOKEN,
      },
    });
    assert.equal(boot.status, 201, JSON.stringify(boot.body));
    const signIn = await apiRequest("/api/auth/sign-in", {
      method: "POST",
      body: { email: "od12-admin@stackmate.local", password: "Od12SuperPass123!" },
    });
    assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
    const setCookies =
      typeof signIn.headers.getSetCookie === "function"
        ? signIn.headers.getSetCookie()
        : [];
    const pair = setCookies.find((c) => c.startsWith("stackmate_session="));
    assert.ok(pair, "super admin sign-in must set a stackmate_session cookie");
    superCookie = pair!.split(";")[0]!;

    await createUser("OD-12 User A", USER_A_EMAIL, USER_A_PASSWORD);
    await createUser("OD-12 User B", USER_B_EMAIL, USER_B_PASSWORD);
    await createUser("OD-12 User C", USER_C_EMAIL, USER_C_PASSWORD);
  });

  it("1. same-IP attacker is locked out: 10x401, 11th 429, correct password still 429", { timeout: 60_000 }, async () => {
    for (let attempt = 1; attempt <= LOCKOUT_MAX; attempt++) {
      const res = await signInAttempt(USER_A_EMAIL, WRONG_PASSWORD, IP_A);
      assert.equal(res.status, 401, `attempt ${attempt} from IP-A: ${JSON.stringify(res.body)}`);
    }
    const eleventh = await signInAttempt(USER_A_EMAIL, WRONG_PASSWORD, IP_A);
    assert.equal(eleventh.status, 429, JSON.stringify(eleventh.body));
    assert.equal(eleventh.body.error.code, "RATE_LIMIT_EXCEEDED");
    // Even the correct password is refused from the locked IP.
    const correct = await signInAttempt(USER_A_EMAIL, USER_A_PASSWORD, IP_A);
    assert.equal(correct.status, 429, JSON.stringify(correct.body));
    assert.equal(correct.body.error.code, "RATE_LIMIT_EXCEEDED");
  });

  it("2. different-IP legitimate user is unaffected while IP-A is locked", { timeout: 60_000 }, async () => {
    // The store holds a lockout bucket for (account A, IP-A) only —
    // no bucket exists for (account A, IP-B).
    assert.equal(
      await store.isRateLimited(lockoutKey(USER_A_EMAIL, IP_A), LOCKOUT_MAX, LOCKOUT_WINDOW_MS),
      true
    );
    assert.equal(
      await store.isRateLimited(lockoutKey(USER_A_EMAIL, IP_B), LOCKOUT_MAX, LOCKOUT_WINDOW_MS),
      false
    );
    // The core of OD-12: the correct password from IP-B signs in
    // while IP-A is locked out of the same account.
    const fromIpB = await signInAttempt(USER_A_EMAIL, USER_A_PASSWORD, IP_B);
    assert.equal(fromIpB.status, 200, JSON.stringify(fromIpB.body));
    // And the IP-A lockout still holds afterwards — the IP-B
    // success did not clear it.
    const stillLocked = await signInAttempt(USER_A_EMAIL, USER_A_PASSWORD, IP_A);
    assert.equal(stillLocked.status, 429, JSON.stringify(stillLocked.body));
    assert.equal(stillLocked.body.error.code, "RATE_LIMIT_EXCEEDED");
  });

  it("3. buckets are per (account, IP): IP-B accumulates its own failures, not IP-A's lockout", { timeout: 60_000 }, async () => {
    // Fresh account B. Lock IP-A first: 10 failures are 401, the
    // 11th is 429 — IP-A is locked for this account too.
    for (let attempt = 1; attempt <= LOCKOUT_MAX; attempt++) {
      const res = await signInAttempt(USER_B_EMAIL, WRONG_PASSWORD, IP_A);
      assert.equal(res.status, 401, `IP-A attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    const ipALocked = await signInAttempt(USER_B_EMAIL, WRONG_PASSWORD, IP_A);
    assert.equal(ipALocked.status, 429, JSON.stringify(ipALocked.body));
    assert.equal(ipALocked.body.error.code, "RATE_LIMIT_EXCEEDED");
    // IP-B starts from zero despite IP-A's lockout: 10 failures
    // are still 401 (a global/per-account bucket would 429 the
    // first one here).
    for (let attempt = 1; attempt <= LOCKOUT_MAX; attempt++) {
      const res = await signInAttempt(USER_B_EMAIL, WRONG_PASSWORD, IP_B);
      assert.equal(res.status, 401, `IP-B attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    // The 11th from IP-B is 429 — IP-B accumulated its own bucket.
    const ipBLocked = await signInAttempt(USER_B_EMAIL, WRONG_PASSWORD, IP_B);
    assert.equal(ipBLocked.status, 429, JSON.stringify(ipBLocked.body));
    assert.equal(ipBLocked.body.error.code, "RATE_LIMIT_EXCEEDED");
    // Correct password from IP-B is refused too — IP-B is now locked.
    const correctIpB = await signInAttempt(USER_B_EMAIL, USER_B_PASSWORD, IP_B);
    assert.equal(correctIpB.status, 429, JSON.stringify(correctIpB.body));
  });

  it("4. lockout bucket expires, and success clears ONLY its own (account, IP) bucket", { timeout: 60_000 }, async () => {
    // 4a. Expiry at the store bucket mechanism: the route window is
    // hardcoded to 15 minutes, which cannot be waited out — a short
    // window + a real wait proves the bucket expires and the key is
    // usable again.
    const expiryKey = `od12-expiry-probe:${Date.now()}`;
    await store.checkRateLimit(expiryKey, 3, 100);
    await store.checkRateLimit(expiryKey, 3, 100);
    await store.checkRateLimit(expiryKey, 3, 100);
    await assert.rejects(store.checkRateLimit(expiryKey, 3, 100), (err: any) => {
      assert.equal(err.code, "RATE_LIMIT_EXCEEDED");
      assert.equal(err.statusCode, 429);
      return true;
    });
    assert.equal(await store.isRateLimited(expiryKey, 3, 100), true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(await store.isRateLimited(expiryKey, 3, 100), false);
    // The expired bucket restarts at 1 — usable again.
    await store.checkRateLimit(expiryKey, 3, 100);
    assert.equal(await store.isRateLimited(expiryKey, 3, 100), false);

    // 4b. Success clears ONLY its own (account, IP) bucket (fresh
    // account C). Build a 5-failure bucket on IP-B, then a
    // 3-failure bucket on IP-A.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await signInAttempt(USER_C_EMAIL, WRONG_PASSWORD, IP_B);
      assert.equal(res.status, 401, `IP-B attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await signInAttempt(USER_C_EMAIL, WRONG_PASSWORD, IP_A);
      assert.equal(res.status, 401, `IP-A attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    // Correct sign-in from IP-A succeeds and clears IP-A's bucket.
    const ok = await signInAttempt(USER_C_EMAIL, USER_C_PASSWORD, IP_A);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(
      await store.isRateLimited(lockoutKey(USER_C_EMAIL, IP_A), LOCKOUT_MAX, LOCKOUT_WINDOW_MS),
      false
    );
    // IP-A counts from 1 again: 10 more failures are all 401 (had
    // the bucket survived, the 8th would already be 429), and the
    // 11th trips the lockout again.
    for (let attempt = 1; attempt <= LOCKOUT_MAX; attempt++) {
      const res = await signInAttempt(USER_C_EMAIL, WRONG_PASSWORD, IP_A);
      assert.equal(res.status, 401, `IP-A post-clear attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    const relocked = await signInAttempt(USER_C_EMAIL, WRONG_PASSWORD, IP_A);
    assert.equal(relocked.status, 429, JSON.stringify(relocked.body));
    assert.equal(relocked.body.error.code, "RATE_LIMIT_EXCEEDED");
    // IP-B's bucket was untouched by the IP-A success: it still
    // holds 5 failures, so 5 more are 401 (counts 6..10) and the
    // next one is 429 (had the success cleared it, all 6 would
    // be 401).
    assert.equal(
      await store.isRateLimited(lockoutKey(USER_C_EMAIL, IP_B), LOCKOUT_MAX, LOCKOUT_WINDOW_MS),
      false,
      "IP-B bucket at 5/10 must not yet read as limited"
    );
    for (let attempt = 6; attempt <= LOCKOUT_MAX; attempt++) {
      const res = await signInAttempt(USER_C_EMAIL, WRONG_PASSWORD, IP_B);
      assert.equal(res.status, 401, `IP-B attempt ${attempt}: ${JSON.stringify(res.body)}`);
    }
    const ipBTripped = await signInAttempt(USER_C_EMAIL, WRONG_PASSWORD, IP_B);
    assert.equal(ipBTripped.status, 429, JSON.stringify(ipBTripped.body));
    assert.equal(ipBTripped.body.error.code, "RATE_LIMIT_EXCEEDED");
  });
});
