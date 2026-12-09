export interface HyperdriveBinding {
  readonly connectionString: string;
  readonly host?: string;
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
}

export interface R2ObjectBodyLike {
  readonly key: string;
  readonly size: number;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
  /**
   * Present on ranged reads: the byte range actually returned
   * (Cloudflare R2 Workers API — `get(key, { range })`).
   */
  readonly range?: { offset: number; length: number };
  /**
   * The object body as a stream. Absent only when a precondition
   * (`onlyIf`) fails — not used by this codebase, so callers may
   * treat a missing body on a found object as an internal error.
   */
  readonly body?: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Metadata-only view of an object (what `head()` returns). */
export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly httpMetadata?: { contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

export interface R2BucketBinding {
  put(
    key: string,
    // ReadableStream: streamed uploads (database backups) so a large
    // archive never has to fit in Worker memory at once.
    value: ArrayBuffer | Uint8Array | string | ReadableStream<Uint8Array>,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    }
  ): Promise<{ key: string; size: number }>;
  /**
   * Whole object, or — with `range` — only the requested bytes
   * (Cloudflare R2 Workers API, "Ranged reads": `{ offset, length }`,
   * `{ offset }`, `{ length }` or `{ suffix }`). The returned body's
   * `.body` stream carries only the range; `.range` reports it.
   */
  get(
    key: string,
    options?: {
      range?: { offset?: number; length?: number; suffix?: number };
    }
  ): Promise<R2ObjectBodyLike | null>;
  /** Metadata only, no body — for totals without downloading. */
  head(key: string): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
  /** List objects (backup file inventory / restore clean-up). */
  list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<{
    objects: R2ObjectLike[];
    truncated: boolean;
    cursor?: string;
  }>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface StackMateBindings {
  APP_ENV: "local" | "test" | "staging" | "production";
  /**
   * Canonical public host for THIS deployment (Boss 2026-12-09:
   * domain is deployment config, never hardcoded — the project
   * deploys on any domain with zero code change). Set via env /
   * wrangler vars, e.g. CANONICAL_HOST=app.example.com. When set,
   * APP_URL / API_URL / BETTER_AUTH_URL / TRUSTED_ORIGINS all
   * derive from https://CANONICAL_HOST unless explicitly
   * overridden. Empty when unset (local split-origin dev).
   */
  CANONICAL_HOST: string;
  /**
   * Comma-separated extra hosts that 308-redirect to the
   * canonical host (path+query preserved). Empty = no redirect.
   * Redirect hosts are never trusted origins, never get cookies.
   */
  REDIRECT_HOSTS: string;
  APP_URL: string;
  API_URL: string;
  DEFAULT_TIMEZONE: string;
  DEFAULT_CURRENCY: string;
  TRUSTED_ORIGINS: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  ENCRYPTION_KEY_V1: string;
  ACTIVE_ENCRYPTION_KEY_VERSION: string;
  LICENSE_VERIFIER_SECRET: string;
  CHECKOUT_TOKEN_SECRET: string;
  /**
   * First-admin setup token (Security, 2026-11-15): the operator-set
   * secret that gates POST /api/auth/bootstrap-super-admin. OPTIONAL by
   * design — when unset/empty the bootstrap endpoint is DISABLED entirely
   * (it answers 404, as if it did not exist). It is NEVER given a
   * fallback/default value: a default would let anyone who reads the
   * source claim a fresh instance. Set it as a Worker secret in the
   * Cloudflare dashboard (staging/production) or in local env.
   * When set in staging/production it must be at least 32 characters;
   * resolveRuntimeConfig throws otherwise (fail-closed at boot).
   */
  SETUP_TOKEN?: string | undefined;
  LICENSE_SIGNING_PRIVATE_JWK?: string | undefined;
  LICENSE_SIGNING_PUBLIC_JWK?: string | undefined;
  LICENSE_SIGNING_KEY_ID: string;
  R2_BUCKET_NAME: string;
  META_GRAPH_API_VERSION: string;
  HYPERDRIVE_NO_CACHE: HyperdriveBinding;
  HYPERDRIVE_CACHED?: HyperdriveBinding;
  R2_BUCKET?: R2BucketBinding | undefined;
  /** Workers Static Assets binding (admin SPA), when deployed. */
  ASSETS?: { fetch(request: Request): Promise<Response> } | undefined;
  /**
   * Round C H4 retention (days, 0/unset = disabled — the safe
   * default). Only terminal rows older than the window are pruned,
   * in bounded batches, by the cron retention job. Audit logs are
   * never pruned by this job (immutability + legal retention).
   */
  RETENTION_TRACKING_DAYS?: string | undefined;
  RETENTION_WEBHOOK_DAYS?: string | undefined;
  RETENTION_OUTBOX_DAYS?: string | undefined;
  RETENTION_LICENSE_EVENTS_DAYS?: string | undefined;
  /**
   * Plain Postgres connection string (OD-11, 2026-11-28): Hyperdrive
   * is OPTIONAL. When no HYPERDRIVE_NO_CACHE binding is configured,
   * resolveRuntimeConfig fills the connection from this value (Worker
   * secret/var via the fetch handler's `env` argument) or from
   * process.env.DATABASE_URL (plain Node/Docker). The binding, when
   * present, always wins over DATABASE_URL. In staging/production at
   * least one of the two must be present or boot fails closed.
   * The value itself is NEVER logged or included in an error message.
   */
  DATABASE_URL?: string | undefined;
}

export function resolveRuntimeConfig(rawEnv: Partial<StackMateBindings> = {}): StackMateBindings {
  const appEnvRaw = rawEnv.APP_ENV ?? process.env.APP_ENV ?? "local";
  if (!["local", "test", "staging", "production"].includes(appEnvRaw)) {
    // An unrecognised APP_ENV (e.g. "prod") must never fall through
    // to the local dev-secret defaults.
    throw new Error(`APP_ENV '${appEnvRaw}' is invalid. Use local, test, staging, or production.`);
  }
  const appEnv = appEnvRaw as StackMateBindings["APP_ENV"];
  const isProd = appEnv === "production" || appEnv === "staging";

  // H-7: APP_ENV defaults to "local" — which silently enables the
  // hardcoded dev secrets below. That default is only legitimate for
  // a bare local run. A deployment that carries a Hyperdrive binding
  // (or a DATABASE_URL, or runs with NODE_ENV=production) but no
  // APP_ENV is misconfigured: fail boot loudly instead of serving
  // with known dev secrets. All known callers pass APP_ENV explicitly.
  const appEnvExplicitlySet =
    rawEnv.APP_ENV !== undefined || process.env.APP_ENV !== undefined;
  const databaseUrlPresent =
    rawEnv.DATABASE_URL !== undefined || process.env.DATABASE_URL !== undefined;
  if (
    !appEnvExplicitlySet &&
    (rawEnv.HYPERDRIVE_NO_CACHE !== undefined ||
      databaseUrlPresent ||
      process.env.NODE_ENV === "production")
  ) {
    throw new Error(
      "APP_ENV must be set (local, test, staging, or production). It defaults to 'local' only for a bare local run; a deployment without APP_ENV would silently use development secrets."
    );
  }

  const betterAuthSecret =
    rawEnv.BETTER_AUTH_SECRET ??
    process.env.BETTER_AUTH_SECRET ??
    (isProd ? "" : "local-dev-better-auth-secret-minimum-32-chars-long");
  const encryptionKeyV1 =
    rawEnv.ENCRYPTION_KEY_V1 ??
    process.env.ENCRYPTION_KEY_V1 ??
    (isProd ? "" : "local-dev-aes-256-gcm-master-key-32-bytes-seed!!");
  const licenseVerifierSecret =
    rawEnv.LICENSE_VERIFIER_SECRET ??
    process.env.LICENSE_VERIFIER_SECRET ??
    (isProd ? "" : "local-dev-license-verifier-hmac-secret-key-2026");
  const checkoutTokenSecret =
    rawEnv.CHECKOUT_TOKEN_SECRET ??
    process.env.CHECKOUT_TOKEN_SECRET ??
    (isProd ? "" : "local-dev-checkout-access-token-hmac-secret-2026");
  const setupToken =
    rawEnv.SETUP_TOKEN ?? process.env.SETUP_TOKEN ?? "";

  // Domain config (Boss 2026-12-09): NO domain is hardcoded. The
  // deployment sets CANONICAL_HOST (env / wrangler vars) and every
  // URL var derives from it; explicit APP_URL/API_URL/
  // BETTER_AUTH_URL/TRUSTED_ORIGINS still win when set (split-origin
  // local dev, staging workers.dev). REDIRECT_HOSTS lists extra
  // hosts that 308 to the canonical host; empty = no redirect.
  const canonicalHost = (
    rawEnv.CANONICAL_HOST ??
    process.env.CANONICAL_HOST ??
    ""
  )
    .trim()
    .toLowerCase();
  const redirectHosts = (
    rawEnv.REDIRECT_HOSTS ??
    process.env.REDIRECT_HOSTS ??
    ""
  )
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .join(",");
  const canonicalOrigin = canonicalHost ? `https://${canonicalHost}` : "";
  const explicitAppUrl = rawEnv.APP_URL ?? process.env.APP_URL;
  // Resolved URL vars (shared by the isProd validation below and the
  // returned config, so the validated values are the served values).
  const appUrl = explicitAppUrl || canonicalOrigin || "http://localhost:5173";
  const derivedOrigin =
    canonicalOrigin || (isProd && explicitAppUrl ? explicitAppUrl : undefined);
  const apiUrl =
    rawEnv.API_URL ?? process.env.API_URL ?? derivedOrigin ?? "http://localhost:8787";
  const betterAuthUrl =
    rawEnv.BETTER_AUTH_URL ??
    process.env.BETTER_AUTH_URL ??
    derivedOrigin ??
    "http://localhost:8787";
  const trustedOrigins =
    rawEnv.TRUSTED_ORIGINS ??
    process.env.TRUSTED_ORIGINS ??
    derivedOrigin ??
    "http://localhost:5173,http://localhost:8787";

  if (isProd) {
    if (!betterAuthSecret || betterAuthSecret.length < 32) {
      throw new Error("BETTER_AUTH_SECRET must be set and at least 32 characters in staging/production.");
    }
    if (!encryptionKeyV1 || encryptionKeyV1.length < 32) {
      throw new Error("ENCRYPTION_KEY_V1 must be set in staging/production.");
    }
    if (!licenseVerifierSecret || licenseVerifierSecret.length < 32) {
      throw new Error("LICENSE_VERIFIER_SECRET must be set and at least 32 characters in staging/production.");
    }
    if (!checkoutTokenSecret || checkoutTokenSecret.length < 32) {
      throw new Error("CHECKOUT_TOKEN_SECRET must be set and at least 32 characters in staging/production.");
    }
    // A-09: the URL vars are validated HERE, at boot/config time —
    // never per-request. A staging/production deploy that still
    // points at localhost, or carries an unparseable URL value, fails
    // fast instead of serving (or silently passing a broken value
    // through the per-request check, as the old code did for
    // unparseable values). Test/local envs are exempt: localhost is
    // correct there. The RESOLVED values are validated — not just the
    // explicitly-set ones — so a staging deploy that OMITS the vars
    // still fails closed on the localhost defaults.
    const localhostHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
    const checkUrlVar = (name: string, value: string | undefined): void => {
      if (!value) return;
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new Error(
          `Server misconfiguration: ${name} ('${value}') is not a parseable URL in ${appEnv}.`
        );
      }
      if (localhostHosts.has(parsed.hostname.toLowerCase())) {
        throw new Error(
          `Server misconfiguration: ${name} points at localhost in ${appEnv}.`
        );
      }
    };
    checkUrlVar("APP_URL", appUrl);
    checkUrlVar("API_URL", apiUrl);
    checkUrlVar("BETTER_AUTH_URL", betterAuthUrl);
    for (const origin of trustedOrigins.split(",")) {
      checkUrlVar("TRUSTED_ORIGINS", origin.trim() || undefined);
    }
    // Domain shape validation: hostnames only, redirect host can
    // never be the canonical host (that would loop / trust the
    // short host). Any domain is allowed — shape, not identity.
    const hostnameRe =
      /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
    if (canonicalHost && !hostnameRe.test(canonicalHost)) {
      throw new Error(
        `Server misconfiguration: CANONICAL_HOST ('${canonicalHost}') is not a valid hostname in ${appEnv}.`
      );
    }
    for (const host of redirectHosts.split(",").filter(Boolean)) {
      if (!hostnameRe.test(host)) {
        throw new Error(
          `Server misconfiguration: REDIRECT_HOSTS entry ('${host}') is not a valid hostname in ${appEnv}.`
        );
      }
      if (host === canonicalHost) {
        throw new Error(
          "Server misconfiguration: REDIRECT_HOSTS must not contain CANONICAL_HOST."
        );
      }
    }
    if (redirectHosts && !canonicalHost && !explicitAppUrl) {
      throw new Error(
        "Server misconfiguration: REDIRECT_HOSTS is set but neither CANONICAL_HOST nor APP_URL names the canonical origin."
      );
    }
    // A short SETUP_TOKEN is barely better than none: reject it at boot
    // instead of serving a weakly-gated bootstrap endpoint. Unset is
    // fine — the endpoint is disabled then (see app.ts).
    if (setupToken && setupToken.length < 32) {
      throw new Error("SETUP_TOKEN must be at least 32 characters when set in staging/production.");
    }
    // OD-11 (2026-11-28): Hyperdrive is OPTIONAL. Staging/production
    // needs a database connection from SOMEWHERE — either the
    // HYPERDRIVE_NO_CACHE binding or a DATABASE_URL (Worker
    // secret/var or process.env). Only when NEITHER is present does
    // boot fail. The connection-string value is never logged or
    // included in the error message.
    const databaseUrl =
      rawEnv.DATABASE_URL ?? process.env.DATABASE_URL ?? "";
    if (!rawEnv.HYPERDRIVE_NO_CACHE?.connectionString && !databaseUrl) {
      throw new Error(
        "No database connection configured in staging/production: set the HYPERDRIVE_NO_CACHE binding or a DATABASE_URL secret/var."
      );
    }
  }

  // OD-11: the fallback is the SAME code path local tests already
  // exercise — the resolved HYPERDRIVE_NO_CACHE.connectionString is
  // the single source every call site reads. Resolution order:
  // explicit binding first (it always wins), then DATABASE_URL from
  // the Worker env argument, then process.env.DATABASE_URL, then the
  // bare-local default. No separate DATABASE_URL code path exists.
  const fallbackDbUrl =
    rawEnv.DATABASE_URL ??
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5432/stackmate";

  return {
    APP_ENV: appEnv,
    CANONICAL_HOST: canonicalHost,
    REDIRECT_HOSTS: redirectHosts,
    APP_URL: appUrl,
    API_URL: apiUrl,
    DEFAULT_TIMEZONE: rawEnv.DEFAULT_TIMEZONE ?? process.env.DEFAULT_TIMEZONE ?? "Asia/Dhaka",
    DEFAULT_CURRENCY: rawEnv.DEFAULT_CURRENCY ?? process.env.DEFAULT_CURRENCY ?? "BDT",
    TRUSTED_ORIGINS: trustedOrigins,
    BETTER_AUTH_SECRET: betterAuthSecret,
    BETTER_AUTH_URL: betterAuthUrl,
    ENCRYPTION_KEY_V1: encryptionKeyV1,
    ACTIVE_ENCRYPTION_KEY_VERSION:
      rawEnv.ACTIVE_ENCRYPTION_KEY_VERSION ?? process.env.ACTIVE_ENCRYPTION_KEY_VERSION ?? "v3",
    LICENSE_VERIFIER_SECRET: licenseVerifierSecret,
    CHECKOUT_TOKEN_SECRET: checkoutTokenSecret,
    SETUP_TOKEN: setupToken || undefined,
    LICENSE_SIGNING_PRIVATE_JWK:
      rawEnv.LICENSE_SIGNING_PRIVATE_JWK ?? process.env.LICENSE_SIGNING_PRIVATE_JWK,
    LICENSE_SIGNING_PUBLIC_JWK:
      rawEnv.LICENSE_SIGNING_PUBLIC_JWK ?? process.env.LICENSE_SIGNING_PUBLIC_JWK,
    LICENSE_SIGNING_KEY_ID:
      rawEnv.LICENSE_SIGNING_KEY_ID ?? process.env.LICENSE_SIGNING_KEY_ID ?? "sm-ed25519-2026-11",
    R2_BUCKET_NAME:
      rawEnv.R2_BUCKET_NAME ?? process.env.R2_BUCKET_NAME ?? "stackmate-private-assets",
    META_GRAPH_API_VERSION:
      rawEnv.META_GRAPH_API_VERSION ?? process.env.META_GRAPH_API_VERSION ?? "v21.0",
    HYPERDRIVE_NO_CACHE: rawEnv.HYPERDRIVE_NO_CACHE ?? { connectionString: fallbackDbUrl },
    HYPERDRIVE_CACHED:
      rawEnv.HYPERDRIVE_CACHED ?? rawEnv.HYPERDRIVE_NO_CACHE ?? { connectionString: fallbackDbUrl },
    R2_BUCKET: rawEnv.R2_BUCKET,
    RETENTION_TRACKING_DAYS: rawEnv.RETENTION_TRACKING_DAYS ?? process.env.RETENTION_TRACKING_DAYS,
    RETENTION_WEBHOOK_DAYS: rawEnv.RETENTION_WEBHOOK_DAYS ?? process.env.RETENTION_WEBHOOK_DAYS,
    RETENTION_OUTBOX_DAYS: rawEnv.RETENTION_OUTBOX_DAYS ?? process.env.RETENTION_OUTBOX_DAYS,
    RETENTION_LICENSE_EVENTS_DAYS: rawEnv.RETENTION_LICENSE_EVENTS_DAYS ?? process.env.RETENTION_LICENSE_EVENTS_DAYS,
  };
}

