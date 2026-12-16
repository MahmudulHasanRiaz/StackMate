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

  // Round 2 (live 2026-12-08, after the round-1 fix deployed):
  // sign-out STILL bounced back to the signed-in dashboard. A browser
  // can present several session cookies at once — plain + __Secure-
  // Better Auth names, duplicates, and the legacy __Host- cookie
  // that /me's raw-token fallback accepts. Better Auth's parser
  // keeps the LAST duplicate and URL-decodes; first-match extraction
  // revoked the wrong (stale) row and left the live one. Every
  // presented token must be revoked and every cookie name cleared.
  it("revokes every presented token: plain + __Secure- + legacy __Host-", async () => {
    const state = {
      sessions: [
        { id: "s1", token: "raw-token-1", user_id: "u1" },
        { id: "s2", token: "raw-token-2", user_id: "u1" },
        { id: "s3", token: "legacy-token", user_id: "u1" },
        { id: "s4", token: "other-device", user_id: "u1" },
      ],
    };
    let directDeleteWhere: unknown = null;
    const store = {
      state,
      drizzleDb: {
        delete: () => ({
          where: async (where: unknown) => {
            directDeleteWhere = where;
          },
        }),
      },
      withTransaction: async (fn: (s: typeof state) => void) => fn(state),
    };
    const result = await signOutStaffSession(store as never, {
      auth: null,
      cookieHeader: [
        "better-auth.session_token=raw-token-1.sig",
        "__Secure-better-auth.session_token=raw-token-2.sig",
        "__Host-stackmate_session=legacy-token",
      ].join("; "),
    });
    assert.deepEqual(
      store.state.sessions.map((s) => s.id),
      ["s4"],
      "all presented session rows must be deleted; unpresented untouched"
    );
    assert.ok(directDeleteWhere, "direct sessions-table delete must run");
    for (const name of [
      "better-auth.session_token",
      "__Secure-better-auth.session_token",
      "better-auth.session_data",
      "__Secure-better-auth.session_data",
      "stackmate_session",
      "__Host-stackmate_session",
    ]) {
      assert.ok(
        result.set_cookie.some((c) => c.startsWith(`${name}=;`)),
        `must clear ${name}`
      );
    }
    const hostClear = result.set_cookie.find((c) =>
      c.startsWith("__Host-stackmate_session=;")
    );
    assert.ok(hostClear?.includes("Secure"), "__Host- clear must carry Secure");
    assert.ok(hostClear?.includes("Path=/"), "__Host- clear must carry Path=/");
  });

  it("revokes duplicate cookie names (last is the live one) and encoded values", async () => {
    const store = fakeStore();
    await signOutStaffSession(store as never, {
      auth: null,
      cookieHeader:
        "__Secure-better-auth.session_token=raw-token-1.sig; " +
        "__Secure-better-auth.session_token=raw-token-2.sig%3D",
    });
    assert.deepEqual(store.state.sessions.map((s) => s.id), []);
  });
});
