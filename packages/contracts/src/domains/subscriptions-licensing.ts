import { v } from "../common/validator.ts";
import type { TypedEntitlementValue } from "./catalog.ts";

export const SUBSCRIPTION_STATUSES = [
  "trialing",
  "pending",
  "active",
  "past_due",
  "paused",
  "cancelled",
  "expired",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const LICENSE_STATUSES = ["pending", "active", "expired", "suspended", "revoked"] as const;
export type LicenseStatus = (typeof LICENSE_STATUSES)[number];

export const ACTIVATION_STATUSES = ["active", "deactivated", "blocked"] as const;
export type ActivationStatus = (typeof ACTIVATION_STATUSES)[number];

export const ACTIVATION_ENVIRONMENTS = ["production", "staging", "development", "other"] as const;
export type ActivationEnvironment = (typeof ACTIVATION_ENVIRONMENTS)[number];

export const ActivateLicenseRequestSchema = v.object({
  license_key: v.string().trim().min(12).max(128),
  product_code: v.string().trim().min(2).max(60),
  integration_profile: v.string().trim().min(2).max(80).default("default"),
  installation_id: v.string().trim().min(6).max(200),
  site_url: v.string().url().optional(),
  environment: v.enum(ACTIVATION_ENVIRONMENTS).default("production"),
  product_version: v.string().trim().max(60).optional(),
  client_version: v.string().trim().max(60).optional(),
});

export const ValidateLicenseRequestSchema = v.object({
  license_key: v.string().trim().min(12).max(128),
  product_code: v.string().trim().min(2).max(60),
  integration_profile: v.string().trim().min(2).max(80).default("default"),
  installation_id: v.string().trim().min(6).max(200),
  site_url: v.string().url().optional(),
  environment: v.enum(ACTIVATION_ENVIRONMENTS).default("production"),
  product_version: v.string().trim().max(60).optional(),
});

export const DeactivateLicenseRequestSchema = v.object({
  license_key: v.string().trim().min(12).max(128),
  product_code: v.string().trim().min(2).max(60),
  integration_profile: v.string().trim().min(2).max(80).default("default"),
  installation_id: v.string().trim().min(6).max(200),
  reason: v.string().trim().max(200).optional(),
});

export const AdminManualGrantLicenseSchema = v.object({
  customer_id: v.string().uuid(),
  product_id: v.string().uuid(),
  activation_limit: v.number().int().min(1).max(10000).default(1),
  // Licence domain restriction (0038): max distinct domains this
  // licence may run on. Omitted = product default_max_domains (0039).
  max_domains: v.number().int().min(1).max(10000).optional(),
  // Optional pre-registered domains (bare domain or URL; normalized
  // server-side). Non-empty = locked mode: ONLY these domains may
  // activate/validate, nothing auto-registers. Empty/omitted = the
  // first max_domains activation domains auto-register.
  domains: v.array(v.string().trim().min(1).max(2048), { max: 10000 }).optional(),
  expires_at: v.string().trim().nullable().optional(),
  reason: v.string().trim().min(3).max(500),
  entitlements: v.record(v.unknown()),
});

/** Admin: add/change one registered domain on a licence. */
export const AdminLicenseDomainSchema = v.object({
  domain: v.string().trim().min(1).max(2048),
});

/** Admin: change a licence's max domain count. */
export const AdminLicenseDomainLimitSchema = v.object({
  max_domains: v.number().int().min(1).max(10000),
});

export const LICENSE_DOMAIN_SOURCES = ["pre_registered", "auto"] as const;
export type LicenseDomainSource = (typeof LICENSE_DOMAIN_SOURCES)[number];
/** pre_registered = locked to admin-set domains; auto = first-N wins. */
export type LicenseDomainMode = "pre_registered" | "auto";

export interface EntitlementTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  entitlement_version: number;
  product_code: string;
  license_status: LicenseStatus;
  grace_until: string | null;
  activation_usage: {
    active_count: number;
    activation_limit: number;
  };
  // Domain restriction (0038), additive: the domain this token was
  // issued for (normalized; null when the client sent no site_url
  // and none was on record, or a development host), plus usage.
  domain: string | null;
  domain_usage: {
    registered_count: number;
    max_domains: number;
    mode: LicenseDomainMode;
  };
  entitlements: Record<string, TypedEntitlementValue>;
}

/**
 * Normalizes a domain or URL to a lowercase ASCII (punycode) hostname
 * with no scheme, credentials, port, path, query, fragment, or
 * trailing dot. One leading "www." label is stripped, so
 * www.example.com and example.com are the SAME domain for licence
 * restriction; every other subdomain (staging.example.com,
 * shop.example.com) is its own domain and consumes its own slot.
 *
 * Security rules (licence domain restriction, 0038):
 * - Only http/https URLs, or a bare hostname (admin input). Any other
 *   scheme, embedded credentials, whitespace/control characters, or
 *   percent-encoding in the host is rejected, never silently fixed.
 * - IDN is converted to punycode by the URL parser (xn--...), so a
 *   Unicode look-alike can never alias an ASCII domain.
 * - Labels must be LDH (letters/digits/hyphen, no leading/trailing
 *   hyphen, 1-63 chars); at least two labels unless the host is a
 *   development host (localhost). A numeric TLD is rejected (that is
 *   a malformed IP, not a domain). IP literals are canonicalized by
 *   the URL parser (0x7f.1 -> 127.0.0.1) and kept as-is otherwise.
 * Throws Error with a client-safe message on any invalid input.
 */
export function normalizeInstallationDomain(urlOrDomain: string): string {
  const trimmed = urlOrDomain.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`Invalid domain in '${urlOrDomain}'.`);
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(trimmed);
  if (schemeMatch && !/^https?$/i.test(schemeMatch[1]!)) {
    throw new Error(`Invalid domain in '${urlOrDomain}'. Only http(s) URLs or a bare domain are accepted.`);
  }
  const candidate = schemeMatch ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid domain in '${urlOrDomain}'.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid domain in '${urlOrDomain}'. Credentials must not be embedded in the site URL.`);
  }
  // URL.hostname is already lowercase + punycode; strip one trailing
  // root dot (example.com. == example.com) and one leading www.
  let host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
  if (host.startsWith("www.") && host.length > 4) host = host.slice(4);
  host = host.replace(/\.+$/, "");
  if (!host || host.length > 253 || host.includes("%") || host.includes("_")) {
    throw new Error(`Invalid domain in '${urlOrDomain}'.`);
  }
  // IP literals: URL already canonicalized IPv4; IPv6 arrives in
  // brackets in href but bare in hostname. Zone ids never survive.
  if (host.includes(":")) {
    if (!/^[0-9a-f:]+$/i.test(host)) throw new Error(`Invalid domain in '${urlOrDomain}'.`);
    return host.toLowerCase();
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  const labels = host.split(".");
  if (labels.length < 2 && host !== "localhost") {
    throw new Error(`Invalid domain in '${urlOrDomain}'. A full domain (e.g. example.com) is required.`);
  }
  for (const label of labels) {
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw new Error(`Invalid domain in '${urlOrDomain}'.`);
    }
  }
  if (/^\d+$/.test(labels[labels.length - 1]!)) {
    throw new Error(`Invalid domain in '${urlOrDomain}'.`);
  }
  return host;
}

/**
 * Development hosts never consume a domain slot and are always
 * allowed (even on a pre-registered/locked licence): localhost and
 * *.localhost, loopback IPs (127.0.0.0/8, ::1), and the reserved
 * *.local / *.test suffixes. This is HOST-based only — a client
 * claiming environment=development on a real domain still counts
 * that domain, and a staging subdomain of a real domain counts as
 * its own domain. Non-loopback IP literals count as domains.
 */
export function isDevelopmentDomain(normalizedDomain: string): boolean {
  const host = normalizedDomain.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".test") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}
