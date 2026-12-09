/**
 * Canonical-host redirect — fully env-driven (Boss 2026-12-09:
 * no domain is hardcoded; the project deploys on any domain with
 * configuration only, zero code change).
 *
 * Deployment config (env / wrangler vars):
 *   CANONICAL_HOST=app.example.com        (primary host)
 *   REDIRECT_HOSTS=short.example.com,www.example.com
 *                                         (308 -> canonical,
 *                                          path+query preserved)
 * Empty REDIRECT_HOSTS = no redirect. The canonical origin may
 * also come from APP_URL when CANONICAL_HOST is unset.
 *
 * The redirect runs in the Worker entrypoint BEFORE env
 * resolution / store creation, so it works even if the database
 * is down and never touches auth: cookies are only ever set on
 * the canonical host, and redirect hosts are never trusted
 * origins.
 */
import { X_ROBOTS_TAG } from "./noindex.ts";

export interface HostRedirectConfig {
  canonicalHost?: string | undefined;
  redirectHosts?: string | undefined;
  appUrl?: string | undefined;
}

function normalizeHost(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function parseRedirectHosts(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Canonical origin from config, or null when unconfigured/invalid. */
export function canonicalOriginOf(config: HostRedirectConfig): string | null {
  const host = normalizeHost(config.canonicalHost);
  if (host) return `https://${host}`;
  if (config.appUrl) {
    try {
      return new URL(config.appUrl).origin;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Returns the 308 redirect Response when the request host is a
 * configured redirect host, or null when the request should be
 * served normally (canonical host, unconfigured, anything else).
 */
export function canonicalHostRedirect(
  request: Request,
  config: HostRedirectConfig = {}
): Response | null {
  const redirectHosts = parseRedirectHosts(config.redirectHosts);
  if (redirectHosts.length === 0) return null;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (!redirectHosts.includes(url.hostname.toLowerCase())) return null;
  const origin = canonicalOriginOf(config);
  if (!origin) return null;
  if (new URL(origin).hostname.toLowerCase() === url.hostname.toLowerCase()) {
    return null; // never loop onto ourselves
  }
  const target = new URL(url.pathname + url.search, origin);
  return new Response(null, {
    status: 308,
    headers: { Location: target.toString(), "X-Robots-Tag": X_ROBOTS_TAG },
  });
}
