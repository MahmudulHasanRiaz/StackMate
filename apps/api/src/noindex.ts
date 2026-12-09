/**
 * Search-engine exclusion (Boss 2026-12-09): this app must NEVER
 * be indexed, no part of it. Every Worker response — API, SPA
 * assets, errors, redirects — carries X-Robots-Tag, the SPA shell
 * carries a robots meta tag, and /robots.txt disallows all
 * crawlers on every host and environment.
 */
export const X_ROBOTS_TAG = "noindex, nofollow, noarchive";

export const ROBOTS_TXT_BODY = "User-agent: *\nDisallow: /\n";

/** Return a copy of `response` with the noindex header set. */
export function withNoIndex(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", X_ROBOTS_TAG);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function isRobotsTxtRequest(request: Request): boolean {
  try {
    return new URL(request.url).pathname === "/robots.txt";
  } catch {
    return false;
  }
}

export function robotsTxtResponse(): Response {
  return new Response(ROBOTS_TXT_BODY, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Robots-Tag": X_ROBOTS_TAG,
      "Cache-Control": "public, max-age=86400",
    },
  });
}
