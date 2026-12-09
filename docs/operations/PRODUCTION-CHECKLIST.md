# StackMate production checklist (Boss actions)

Status: **production is NOT provisioned.** Code is production-prep only.
Domain decided by Boss 2026-12-09: primary
**https://stackmate.commercians.com**; **sm.commercians.com**
308-redirects to it (Worker code, `apps/api/src/host-redirect.ts`,
path+query preserved). Production URL vars in wrangler already name
the primary origin; the config guard enforces them exactly.
`scripts/check-production-config.mjs` runs in the production workflow
before backup/migrations and **blocks** while any `REPLACE_WITH_*`
placeholder, staging URL/bucket, cached Hyperdrive binding, or missing
workflow variable remains. Do not invent a domain, ID, bucket, or secret.

## 1. Supabase production database

- [ ] Create a **separate** Supabase production project/database.
      Do not reuse staging. Do not use Neon (dropped 2026-12-08).
- [ ] Copy the **session pooler** connection string (IPv4, port 5432).
      Not Direct (IPv6-only, unreachable from GitHub runners), not the
      transaction pooler (port 6543 — breaks DDL/advisory locks).
- [ ] GitHub → Settings → Environments → `production` → secret
      `DIRECT_DATABASE_URL` = that session-pooler string.

## 2. Hyperdrive (no cache only)

- [ ] Create a Hyperdrive config pointing at the production Supabase
      database with **caching disabled**.
- [ ] Replace `REPLACE_WITH_PRODUCTION_HYPERDRIVE_NO_CACHE_ID` in
      `apps/api/wrangler.jsonc` (top-level production `hyperdrive`).
- [ ] Do **not** create or bind `HYPERDRIVE_CACHED` in production
      (mirrors staging; the guard rejects it).

## 3. R2 buckets (distinct from staging)

- [ ] Create a production R2 bucket and a preview bucket, distinct
      from staging's `stackmate-private-assets` /
      `stackmate-private-assets-preview`.
- [ ] Replace `replace-with-production-r2-bucket-name` and
      `replace-with-production-r2-preview-bucket` in wrangler.
- [ ] GitHub production environment **variable** `BACKUP_R2_BUCKET` =
      the production backup bucket name (distinct from staging).

## 4. Production domain / DNS (decided 2026-12-09)

- Primary: `stackmate.commercians.com` (canonical/API/licence URLs).
- Redirect: `sm.commercians.com` → primary, 308, in Worker code.
- [ ] Confirm the `commercians.com` zone is in the same Cloudflare
      account as the production Worker (commerciansbd). Both hosts
      are declared as Worker **Custom Domains** in wrangler
      `routes`, so Cloudflare creates the DNS records and
      certificates itself on first production deploy — **no manual
      A/AAAA/CNAME records** for `stackmate` or `sm`. If either
      hostname already has a DNS record in the zone, remove it
      first or Custom Domain attachment will conflict.
- [ ] Never remove `"routes": []` from `env.staging` in wrangler:
      `routes` is inheritable and a staging deploy would otherwise
      steal both production domains.
- [ ] GitHub production environment **variable** `STACKMATE_API_URL`
      = `https://stackmate.commercians.com` (exact, no trailing path;
      guard enforces).
- [ ] Remove/retire any `STACKMATE_ADMIN_URL` Pages variable — admin
      serves same-origin from the Worker (no Pages job).

## 5. Worker secrets (Cloudflare dashboard, production Worker)

Set fresh production values, never copied from staging, never committed:

- [ ] `BETTER_AUTH_SECRET` (≥32 chars)
- [ ] `ENCRYPTION_KEY_V1`
- [ ] `LICENSE_VERIFIER_SECRET` (≥32 chars)
- [ ] `CHECKOUT_TOKEN_SECRET` (≥32 chars)
- [ ] `SETUP_TOKEN` (≥32 chars; gates first-admin bootstrap, unset = disabled)
- [ ] Optional, only if used: `LICENSE_SIGNING_PRIVATE_JWK`,
      `LICENSE_SIGNING_PUBLIC_JWK` (signing keys can also be managed
      in-app; do not set half a pair)

Plain vars already in wrangler: `APP_ENV=production`,
`DEFAULT_TIMEZONE=Asia/Dhaka`, `DEFAULT_CURRENCY=BDT`,
`ACTIVE_ENCRYPTION_KEY_VERSION`, `LICENSE_SIGNING_KEY_ID`,
`META_GRAPH_API_VERSION`, retention vars (default `0` = off).

## 6. GitHub production environment

Settings: required reviewer = Boss; deployment branches =
**main only** (production workflow registers from main after the
staging→main merge; workflow_dispatch only, no push trigger).

Secrets:

- [ ] `DIRECT_DATABASE_URL` (session pooler, above)
- [ ] `CLOUDFLARE_API_TOKEN` (Workers + R2 edit on production bucket)
- [ ] `CLOUDFLARE_ACCOUNT_ID`
- [ ] Optional: `BACKUP_ENCRYPTION_PASSWORD`

Variables:

- [ ] `STACKMATE_API_URL`
- [ ] `BACKUP_R2_BUCKET`

## 7. Before first production deploy

- [ ] Merge `staging` → `main` for production (branching rule), only
      when Boss orders production. Readiness checked 2026-12-09:
      staging 191 ahead / main 4 ahead of merge-base; main's only
      divergent file is `.github/workflows/deploy-staging.yml`,
      byte-identical to staging's — merge expected clean. After
      merging, protect `main` (no direct pushes) and delete any
      leftover feature branches.
- [ ] Confirm migrations 0032–0034 data-safety on production data:
      case-insensitive duplicates (users email, site domains, product
      slug, expense category per parent) abort 0033 with a clear error
      until merged by hand; cross-column CHECKs validate existing rows
      and fail loudly on legacy violations. Nothing is auto-merged.
- [ ] Decide retention: `RETENTION_TRACKING_DAYS`,
      `RETENTION_WEBHOOK_DAYS`, `RETENTION_OUTBOX_DAYS`,
      `RETENTION_LICENSE_EVENTS_DAYS` in wrangler vars. Default `0`
      (off). Audit logs are never pruned by the job. Outbox pruning
      cascades to webhook deliveries — opt in deliberately.
- [ ] Run the production workflow manually (type `production`).
      Order: verify → config guard → pre-deploy backup → migrations →
      one Worker (API + admin assets) → smoke (`/api/v1/health`,
      DB-backed `/api/v1/ready`, `/` admin HTML).

## 8. After migrations: RLS / grants live check (required)

Migration 0034 enables RLS deny-all on every public table and revokes
`PUBLIC`/`anon`/`authenticated` grants. The app must connect as a role
that bypasses RLS (Postgres/service role via Hyperdrive). Verify live
in the Supabase SQL editor — this was **not** run from the audit task:

```sql
SELECT current_user,
       (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user);
SELECT count(*) FROM pg_tables
 WHERE schemaname = 'public' AND rowsecurity = false; -- expect 0
```

If the app role does not bypass RLS, queries will be denied — fix the
connection role, do not disable RLS.

## 9. Bootstrap and configure

- [ ] Bootstrap the super admin via `SETUP_TOKEN` flow; sign in.
- [ ] Configure SMTP (Settings → Email; test uses form values, sends
      only to your own address), OAuth providers, 2FA policy.
- [ ] Signing keys, payment methods, tracking/Meta, webhooks.
- [ ] Verify readiness, same-origin admin, sign-in, dashboard.
- [ ] Verify `https://sm.commercians.com/orders?x=1` 308-redirects
      to `https://stackmate.commercians.com/orders?x=1`.
- [ ] Remove `SETUP_TOKEN` Worker secret after bootstrap.
- [ ] Enable backup encryption (Settings → Backups, set password;
      store it outside the Worker) before real data accumulates.
- [ ] Take a backup; test restore on a non-production database.
      Restore notes: redacted passwords require reset; 2FA is
      **disabled on restore** (audited) and users must re-enrol.
- [ ] Check Workers Logs (observability on, query strings redacted).

## Rollback notes

- Migrations are forward-only; a failed migration blocks deploy.
- Pre-deploy backup runs before migrations and blocks on failure.
- Worker rollback: redeploy the previous Worker version in Cloudflare;
  database rollback is restore-from-backup only.

## Provisioning sequence (exact order)

1. Supabase production project → session-pooler string (§1).
2. GitHub `production` environment: reviewer Boss, branches main
   only; secrets `DIRECT_DATABASE_URL`, `CLOUDFLARE_API_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID`, optional `BACKUP_ENCRYPTION_PASSWORD`;
   variables `STACKMATE_API_URL`, `BACKUP_R2_BUCKET` (§6).
3. Cloudflare: production Hyperdrive (caching disabled, origin =
   production Supabase) + production R2 + preview buckets (§2–3);
   replace the two wrangler placeholders via a staging-merged commit.
4. Zone check: `commercians.com` in commerciansbd account; no
   pre-existing `stackmate`/`sm` DNS records (§4).
5. Worker secrets fresh production values (§5), incl. `SETUP_TOKEN`;
   back up `ENCRYPTION_KEY_V1` before first boot.
6. Merge `staging` → `main`, protect main (§7).
7. Run Deploy Production from main (type `production`), approve
   environment; guard → pre-deploy backup → migrations → Worker
   (Custom Domains attach) → smoke.
8. RLS/grants live check (§8), bootstrap super-admin, configure
   SMTP/OAuth/2FA/signing/payment/tracking, remove `SETUP_TOKEN`,
   enable backup encryption, backup + restore test, redirect check,
   confirm cron fires (§9).
