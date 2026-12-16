# StackMate production checklist (Boss actions)

Status: **production provisioning in progress (2026-12-16).**
Production Supabase DB, Hyperdrive and R2 buckets created;
Worker secrets, GitHub production environment and the
staging→main merge remain (exact order at the bottom).
**No domain is hardcoded** (Boss 2026-12-09): the project deploys on
ANY domain with configuration only, zero code change. Current
deployment values configured (config, not code): canonical
**sm.commercians.com** (Boss 2026-12-16, supersedes the earlier
stackmate-primary choice; custom domain is for the PROD worker
only, staging stays on its workers.dev domain), no redirect host. `scripts/check-production-config.mjs` runs in
the production workflow before backup/migrations and **blocks** while
any `REPLACE_WITH_*` placeholder, inconsistent domain config, staging
bucket, cached Hyperdrive binding, or missing workflow variable
remains — it validates shape/consistency, never a specific domain.
Do not invent an ID, bucket, or secret.

Where each domain-related setting lives:

| Setting | Where | Why |
|---|---|---|
| Canonical host (`CANONICAL_HOST`) | env / wrangler vars | Needed at boot; derives APP_URL/API_URL/BETTER_AUTH_URL/TRUSTED_ORIGINS |
| Redirect hosts (`REDIRECT_HOSTS`) | env / wrangler vars | Entrypoint redirect before DB/env resolution |
| Custom Domain attachment (DNS+cert) | Cloudflare dashboard | Platform routing, not code |
| Public base URL for email links | Admin panel Settings → General (`public_base_url`), env `APP_URL` fallback | Safe to change live; links only |
| Email from address/name, support email, app name/title | Admin panel (Settings → Email/General) | Already admin-configured |
| Auth base URL / trusted origins | env only (derived from `CANONICAL_HOST`) | Boot-time security boundary; must not be DB-writable (chicken-and-egg + lockout/escalation risk) |
| OAuth provider credentials | Admin panel Settings → Auth; callback URL shown there derives from the deployment origin — register `https://<canonical-host>/api/auth/callback/<provider>` with the provider | Provider-side registration is per-domain by nature |

Search engines must never index any part of the app (Boss
2026-12-09): Worker sends `X-Robots-Tag: noindex, nofollow,
noarchive` on every response (API, SPA assets, errors, redirects),
the SPA shell carries a robots meta tag, and `/robots.txt` serves
`Disallow: /` on every host/environment.

## 1. Supabase production database

- [x] Create a **separate** Supabase production project/database.
      Done 2026-12-16: project `stackmate-production`, ref
      `ggutfxufkgdoohawlaxj`, Southeast Asia (Singapore),
      designreserve org, Healthy. Database password saved by Boss
      (never in chat/repo). Do not reuse staging. Do not use Neon
      (dropped 2026-12-08).
- [ ] Copy the **session pooler** connection string (IPv4, port 5432).
      Not Direct (IPv6-only, unreachable from GitHub runners), not the
      transaction pooler (port 6543 — breaks DDL/advisory locks).
- [ ] GitHub → Settings → Environments → `production` → secret
      `DIRECT_DATABASE_URL` = that session-pooler string.

## 2. Hyperdrive (no cache only)

- [x] Hyperdrive config created 2026-12-16:
      `stackmate-supabase-production`
      (`3d133932e75245d3a3803faf377db6ee`), caching disabled,
      origin = production Supabase; ID set in wrangler.
- [ ] Do **not** create or bind `HYPERDRIVE_CACHED` in production
      (mirrors staging; the guard rejects it).

## 3. R2 buckets (distinct from staging)

- [x] Production R2 buckets `stackmate-prod-private-assets` and
      `stackmate-prod-private-assets-preview` created private
      2026-12-16 (names set in wrangler).
- [ ] GitHub production environment **variable** `BACKUP_R2_BUCKET` =
      `stackmate-prod-private-assets`.

## 4. Production domain / DNS (configure any domain)

- [x] Canonical hostname set in wrangler production vars:
      `CANONICAL_HOST=sm.commercians.com`, `REDIRECT_HOSTS` empty
      (no redirect). Do NOT set APP_URL/API_URL/BETTER_AUTH_URL/
      TRUSTED_ORIGINS — they derive from `CANONICAL_HOST`.
- [ ] Attach the canonical host (and each redirect host) as a
      **Custom Domain in the Cloudflare dashboard**: Workers →
      production Worker → Settings → Domains & Routes → Add
      Custom Domain. Cloudflare creates DNS + certificates in
      that host's zone (zone must be in the same account). If a
      hostname already has a DNS record, remove it first or
      attachment conflicts. No routes are declared in repo
      config; after every deploy, confirm the dashboard Custom
      Domains are still attached.
- [ ] Never remove `"routes": []` from `env.staging` in wrangler:
      `routes` is inheritable if ever added, and a staging
      deploy must never steal production domains.
- [ ] GitHub production environment **variables**:
      `STACKMATE_API_URL` = `https://sm.commercians.com` (exact, no
      trailing path; guard checks it equals the canonical
      origin) and `REDIRECT_HOSTS` = same value as wrangler
      (drives the redirect smoke; empty skips it).
- [ ] Remove/retire any `STACKMATE_ADMIN_URL` Pages variable — admin
      serves same-origin from the Worker (no Pages job).
- [ ] Changing domain later = change `CANONICAL_HOST` /
      `REDIRECT_HOSTS` + dashboard Custom Domains + GitHub vars,
      redeploy. Zero code change. Update OAuth provider callback
      registrations and Settings → General public base URL if set.

## 5. Worker secrets (GitHub production environment — source of truth)

Boss decision 2026-12-16: Worker secrets live in the GitHub
`production` environment, never typed into the Cloudflare dashboard
(dashboard entries can be wiped by a deploy). Deploy Production syncs
them to the Worker after `wrangler deploy` via
`scripts/sync-worker-secrets.mjs` (`wrangler secret bulk` stdin;
values never printed; missing/invalid fails the deploy).
`BETTER_AUTH_URL`/`TRUSTED_ORIGINS` are not secrets and not synced —
they derive from `CANONICAL_HOST` (§4). Set fresh production values,
never copied from staging, never committed:

- [ ] `BETTER_AUTH_SECRET` (≥32 chars)
- [ ] `ENCRYPTION_KEY_V1` (base64, exactly 32 bytes; back up in password manager before first deploy)
- [ ] `LICENSE_VERIFIER_SECRET` (≥32 chars)
- [ ] `CHECKOUT_TOKEN_SECRET` (≥32 chars)
- [ ] `SETUP_TOKEN` (≥32 chars; gates first-admin bootstrap, unset = disabled)
- [ ] Optional, only if used: `LICENSE_SIGNING_PRIVATE_JWK`,
      `LICENSE_SIGNING_PUBLIC_JWK` (signing keys can also be managed
      in-app; do not set half a pair)

Plain vars in wrangler: `APP_ENV=production`, `CANONICAL_HOST`
(configure, §4), `REDIRECT_HOSTS`, `DEFAULT_TIMEZONE=Asia/Dhaka`,
`DEFAULT_CURRENCY=BDT`, `ACTIVE_ENCRYPTION_KEY_VERSION`,
`LICENSE_SIGNING_KEY_ID`, `META_GRAPH_API_VERSION`, retention vars
(default `0` = off).

## 6. GitHub production environment

Settings: required reviewer = Boss; deployment branches =
**main only** (production workflow registers from main after the
staging→main merge; workflow_dispatch only, no push trigger).

Secrets:

- [ ] `DIRECT_DATABASE_URL` (session pooler, above)
- [ ] `CLOUDFLARE_API_TOKEN` (Workers + R2 edit on production bucket)
- [ ] `CLOUDFLARE_ACCOUNT_ID`
- [ ] Worker secrets from §5 (same names): `ENCRYPTION_KEY_V1`,
      `BETTER_AUTH_SECRET`, `LICENSE_VERIFIER_SECRET`,
      `CHECKOUT_TOKEN_SECRET`, `SETUP_TOKEN`
- [ ] Optional: `BACKUP_ENCRYPTION_PASSWORD`

Variables:

- [ ] `STACKMATE_API_URL` (= `https://<canonical-host>`)
- [ ] `REDIRECT_HOSTS` (same as wrangler; empty allowed)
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
- [ ] Verify `https://sm.commercians.com` serves the production
      Worker (Custom Domain attached, staging untouched on
      workers.dev), and that `/robots.txt` disallows all +
      responses carry
      `X-Robots-Tag: noindex`.
- [ ] Remove `SETUP_TOKEN` from GitHub production environment + Worker after bootstrap (next deploy re-syncs whatever GitHub holds).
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

1. ✅ Supabase production project created 2026-12-16
   (`stackmate-production`, ref `ggutfxufkgdoohawlaxj`, Singapore).
   Boss copies its session-pooler string into the GitHub secret
   below (§1); password never enters chat/repo.
2. GitHub `production` environment: reviewer Boss, branches main
   only; secrets `DIRECT_DATABASE_URL`, `CLOUDFLARE_API_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID`, optional `BACKUP_ENCRYPTION_PASSWORD`;
   variables `STACKMATE_API_URL`, `REDIRECT_HOSTS`,
   `BACKUP_R2_BUCKET` (§6).
3. Cloudflare: production Hyperdrive (caching disabled, origin =
   production Supabase) + production R2 + preview buckets (§2–3);
   replace the two wrangler placeholders via a staging-merged commit.
4. Domain config: set `CANONICAL_HOST`/`REDIRECT_HOSTS` (§4);
   attach Custom Domains in the dashboard after first deploy
   creates the Worker; zone in the same account, no conflicting
   pre-existing DNS records for those hostnames.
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
