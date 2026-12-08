/**
 * Regression (live bug 2026-12-08): sign-out never ended the session.
 * Better Auth's internal sign-out was called with only a Cookie header
 * (no Origin — its origin check rejects cookie-carrying requests
 * without one), the failure was swallowed, and the fallback row delete
 * only knew the legacy stackmate_session cookie. The SPA cleared local
 * state, /me refetched with the still-live cookie, and the session
 * restored itself.
 *
 * signOutStaffSession must therefore revoke the session row by the
 * presented Better Auth cookie token (signed value, __Secure- prefix)
 * even when Better Auth's sign-out throws, forward the request Origin,
 * and always emit clearing Set-Cookie headers for both cookie names.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { signOutStaffSession } from "../src/modules/identity/service.ts";

function fakeStore() {
  const state = {
    sessions: [
      { id: "s1", token: "raw-token-1", user_id: "u1" },
      { id: "s2", token: "raw-token-2", user_id: "u1" },
    ],
  };
  return {
    state,
    drizzleDb: {},
    withTransaction: async (fn: (s: typeof state) => void) => fn(state),
  };
}

describe("signOutStaffSession revocation", () => {
  it("deletes the session row and clears cookies even when Better Auth sign-out throws", async () => {
    const store = fakeStore();
    let seenOrigin: string | null = null;
    const auth = {
      api: {
        signOut: async (opts: { headers: Headers }) => {
          seenOrigin = opts.headers.get("origin");
          throw new Error("MISSING_OR_NULL_ORIGIN");
        },
      },
    };
    const result = await signOutStaffSession(store as never, {
      auth: auth as never,
      cookieHeader: "__Secure-better-auth.session_token=raw-token-1.signature",
      origin: "https://stackmate-api-staging.ad-dawah.workers.dev",
    });
    assert.equal(seenOrigin, "https://stackmate-api-staging.ad-dawah.workers.dev");
    assert.deepEqual(
      store.state.sessions.map((s) => s.id),
      ["s2"],
      "presented session row must be deleted; other sessions untouched"
    );
    assert.ok(
      result.set_cookie.some((c) => c.startsWith("__Secure-better-auth.session_token=;")),
      "must clear the __Secure- cookie"
    );
    assert.ok(
      result.set_cookie.some((c) => c.startsWith("better-auth.session_token=;")),
      "must clear the plain cookie name too"
    );
  });

  it("revokes via the plain cookie name without Better Auth", async () => {
    const store = fakeStore();
    await signOutStaffSession(store as never, {
      auth: null,
      cookieHeader: "better-auth.session_token=raw-token-2.sig",
    });
    assert.deepEqual(store.state.sessions.map((s) => s.id), ["s1"]);
  });
});
