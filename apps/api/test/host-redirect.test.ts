import { describe, expect, it } from "vitest";
import { canonicalHostRedirect } from "../src/host-redirect.ts";
import { resolveRuntimeConfig } from "../src/env.ts";
import {
  isRobotsTxtRequest,
  robotsTxtResponse,
  withNoIndex,
  X_ROBOTS_TAG,
} from "../src/noindex.ts";
import worker from "../src/index.ts";

/**
 * Boss 2026-12-09: NO domain is hardcoded — any domain deploys
 * with configuration only. CANONICAL_HOST + REDIRECT_HOSTS come
 * from env; APP_URL/API_URL/BETTER_AUTH_URL/TRUSTED_ORIGINS
 * derive from the canonical host. Also: the app must NEVER be
 * search-indexed (X-Robots-Tag everywhere + robots.txt).
 */
const CONFIG = {
  canonicalHost: "app.example.com",
  redirectHosts: "short.example.com,www.example.com",
};

describe("canonical host redirect (env-driven, any domain)", () => {
  it("redirects a configured short host root to the canonical origin (308)", () => {
    const res = canonicalHostRedirect(
      new Request("https://short.example.com/"),
      CONFIG
    );
    expect(res?.status).toBe(308);
    expect(res?.headers.get("Location")).toBe("https://app.example.com/");
    expect(res?.headers.get("X-Robots-Tag")).toBe(X_ROBOTS_TAG);
  });

  it("preserves path and query verbatim, redirects non-GET too", () => {
    const res = canonicalHostRedirect(
      new Request("https://www.example.com/orders/ORD-1?tab=invoice&x=1%202", {
        method: "POST",
      }),
      CONFIG
    );
    expect(res?.status).toBe(308);
    expect(res?.headers.get("Location")).toBe(
      "https://app.example.com/orders/ORD-1?tab=invoice&x=1%202"
    );
  });

  it("serves canonical, staging, localhost, lookalike hosts normally", () => {
    for (const url of [
      "https://app.example.com/dashboard",
      "https://stackmate-api-staging.ad-dawah.workers.dev/",
      "http://localhost:8787/",
      "https://short.example.com.evil.example/",
      "https://notshort.example.com/",
    ]) {
      expect(canonicalHostRedirect(new Request(url), CONFIG)).toBeNull();
    }
  });

  it("no config = no redirect; canonical from APP_URL fallback", () => {
    expect(
      canonicalHostRedirect(new Request("https://short.example.com/"))
    ).toBeNull();
    const res = canonicalHostRedirect(
      new Request("https://short.example.com/x"),
      { redirectHosts: "short.example.com", appUrl: "https://app.example.com" }
    );
    expect(res?.headers.get("Location")).toBe("https://app.example.com/x");
  });

  it("never loops when redirect host equals canonical host", () => {
    expect(
      canonicalHostRedirect(new Request("https://app.example.com/"), {
        canonicalHost: "app.example.com",
        redirectHosts: "app.example.com",
      })
    ).toBeNull();
  });
});

describe("env domain derivation", () => {
  it("derives all URL vars from CANONICAL_HOST", () => {
    const env = resolveRuntimeConfig({
      APP_ENV: "test",
      CANONICAL_HOST: "App.Example.COM",
      REDIRECT_HOSTS: " Short.Example.com , www.example.com ",
    });
    expect(env.CANONICAL_HOST).toBe("app.example.com");
    expect(env.REDIRECT_HOSTS).toBe("short.example.com,www.example.com");
    expect(env.APP_URL).toBe("https://app.example.com");
    expect(env.API_URL).toBe("https://app.example.com");
    expect(env.BETTER_AUTH_URL).toBe("https://app.example.com");
    expect(env.TRUSTED_ORIGINS).toBe("https://app.example.com");
  });

  it("explicit vars still win (split-origin local dev unchanged)", () => {
    const env = resolveRuntimeConfig({ APP_ENV: "test" });
    expect(env.APP_URL).toBe("http://localhost:5173");
    expect(env.API_URL).toBe("http://localhost:8787");
    expect(env.CANONICAL_HOST).toBe("");
    expect(env.REDIRECT_HOSTS).toBe("");
  });
});

describe("noindex everywhere", () => {
  it("robots.txt disallows all crawlers with the header", async () => {
    const res = robotsTxtResponse();
    expect(res.headers.get("X-Robots-Tag")).toBe(X_ROBOTS_TAG);
    expect(await res.text()).toBe("User-agent: *\nDisallow: /\n");
    expect(isRobotsTxtRequest(new Request("https://x.example/robots.txt"))).toBe(true);
    expect(isRobotsTxtRequest(new Request("https://x.example/orders"))).toBe(false);
  });

  it("withNoIndex stamps any response", () => {
    const res = withNoIndex(new Response("ok", { status: 201 }));
    expect(res.status).toBe(201);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
  });

  it("worker entrypoint: robots.txt + redirect + asset + error all carry it", async () => {
    const ctx = { waitUntil: () => {} };
    const robots = await worker.fetch(
      new Request("https://short.example.com/robots.txt"),
      { APP_ENV: "test", CANONICAL_HOST: "app.example.com", REDIRECT_HOSTS: "short.example.com" },
      ctx
    );
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("Disallow: /");
    expect(robots.headers.get("X-Robots-Tag")).toBe(X_ROBOTS_TAG);

    const redirect = await worker.fetch(
      new Request("https://short.example.com/orders?x=1"),
      { APP_ENV: "test", CANONICAL_HOST: "app.example.com", REDIRECT_HOSTS: "short.example.com" },
      ctx
    );
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("Location")).toBe("https://app.example.com/orders?x=1");
    expect(redirect.headers.get("X-Robots-Tag")).toBe(X_ROBOTS_TAG);

    const asset = await worker.fetch(
      new Request("https://app.example.com/"),
      {
        APP_ENV: "test",
        CANONICAL_HOST: "app.example.com",
        ASSETS: {
          fetch: async () =>
            new Response("<html></html>", {
              headers: { "Content-Type": "text/html" },
            }),
        },
      },
      ctx
    );
    expect(asset.status).toBe(200);
    expect(asset.headers.get("X-Robots-Tag")).toBe(X_ROBOTS_TAG);

    // Misconfigured production env fails closed WITH the header.
    const error = await worker.fetch(
      new Request("https://app.example.com/api/v1/health"),
      { APP_ENV: "production", CANONICAL_HOST: "app.example.com" },
      ctx
    );
    expect(error.status).toBe(500);
    expect(error.headers.get("X-Robots-Tag")).toBe(X_ROBOTS_TAG);
  });
});
