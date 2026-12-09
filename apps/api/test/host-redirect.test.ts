import { describe, expect, it } from "vitest";
import {
  canonicalHostRedirect,
  PRODUCTION_ORIGIN,
  PRODUCTION_PRIMARY_HOST,
  PRODUCTION_REDIRECT_HOST,
} from "../src/host-redirect.ts";

/**
 * Boss decision 2026-12-09: stackmate.commercians.com is the
 * production primary; sm.commercians.com 308-redirects to it
 * preserving path + query. TRUSTED_ORIGINS / APP_URL / API_URL /
 * BETTER_AUTH_URL in wrangler production vars name the primary
 * origin only (enforced by scripts/check-production-config.mjs).
 */
describe("canonical host redirect", () => {
  it("redirects the short host root to the primary origin (308)", () => {
    const res = canonicalHostRedirect(
      new Request(`https://${PRODUCTION_REDIRECT_HOST}/`)
    );
    expect(res?.status).toBe(308);
    expect(res?.headers.get("Location")).toBe(`${PRODUCTION_ORIGIN}/`);
  });

  it("preserves path and query verbatim", () => {
    const res = canonicalHostRedirect(
      new Request(
        `https://${PRODUCTION_REDIRECT_HOST}/orders/ORD-10001?tab=invoice&x=1%202`
      )
    );
    expect(res?.status).toBe(308);
    expect(res?.headers.get("Location")).toBe(
      `${PRODUCTION_ORIGIN}/orders/ORD-10001?tab=invoice&x=1%202`
    );
  });

  it("redirects non-GET too (308 preserves method/body)", () => {
    const res = canonicalHostRedirect(
      new Request(`https://${PRODUCTION_REDIRECT_HOST}/api/v1/health`, {
        method: "POST",
      })
    );
    expect(res?.status).toBe(308);
    expect(res?.headers.get("Location")).toBe(
      `${PRODUCTION_ORIGIN}/api/v1/health`
    );
  });

  it("serves the primary host normally", () => {
    expect(
      canonicalHostRedirect(
        new Request(`https://${PRODUCTION_PRIMARY_HOST}/dashboard`)
      )
    ).toBeNull();
  });

  it("never redirects staging, localhost, or lookalike hosts", () => {
    for (const url of [
      "https://stackmate-api-staging.ad-dawah.workers.dev/",
      "http://localhost:8787/",
      "https://sm.commercians.com.evil.example/",
      "https://notsm.commercians.com/",
    ]) {
      expect(canonicalHostRedirect(new Request(url))).toBeNull();
    }
  });
});
