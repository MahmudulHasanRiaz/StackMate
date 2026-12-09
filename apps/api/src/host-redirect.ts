/**
 * Production canonical-host redirect (Boss decision 2026-12-09).
 *
 * Primary:  https://stackmate.commercians.com
 * Redirect: https://sm.commercians.com -> primary, 308 (method and
 * body preserved), path + query preserved verbatim.
 *
 * Both hosts are Custom Domains on the production Worker
 * (wrangler.jsonc top-level `routes`; env.staging sets
 * `"routes": []` because routes are inheritable and a staging
 * deploy must never steal the production domains). The redirect
 * runs in the Worker entrypoint BEFORE env resolution / store
 * creation, so it works even if the database is down and never
 * touches auth: cookies are only ever set on the primary host,
 * and TRUSTED_ORIGINS contains the primary origin only.
 */
export const PRODUCTION_PRIMARY_HOST = "stackmate.commercians.com";
export const PRODUCTION_REDIRECT_HOST = "sm.commercians.com";
export const PRODUCTION_ORIGIN = `https://${PRODUCTION_PRIMARY_HOST}`;

/**
 * Returns the 308 redirect Response for the short host, or null
 * when the request should be served normally (primary host,
 * staging workers.dev host, localhost, anything else).
 */
export function canonicalHostRedirect(request: Request): Response | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.hostname !== PRODUCTION_REDIRECT_HOST) return null;
  const target = new URL(url.pathname + url.search, PRODUCTION_ORIGIN);
  return new Response(null, {
    status: 308,
    headers: { Location: target.toString() },
  });
}
