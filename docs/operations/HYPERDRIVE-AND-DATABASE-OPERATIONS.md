# Cloudflare Hyperdrive & Supabase PostgreSQL Operations Guide

## 1. Architecture Overview

StackMate uses **Cloudflare Hyperdrive** as the connection pooling and read-query caching layer between the Cloudflare Worker (`apps/api`) and **Supabase PostgreSQL** on Cloudflare deploys (Neon was dropped by the owner on 2026-12-08 — limits too small; never point any config at Neon again). (OD-11, 2026-11-28: Hyperdrive is optional — Cloudflare-free Docker/VPS deploys connect via a plain Postgres `DATABASE_URL` instead; see ADR-0005.)

```
External Sites / WP Plugins / Admin SPA
                 │
                 ▼
     Cloudflare Worker (Hono API)
       ├── env.HYPERDRIVE_NO_CACHE  ──► Direct consistency (Auth, RBAC, Orders, Payments,
       │                                Subscriptions, Licenses, Idempotency, Outbox)
       └── env.HYPERDRIVE_CACHED    ──► Read-cached public catalog (max_age=60s, swr=15s)
                 │
                 ▼
     Supabase PostgreSQL (Primary Source of Truth)
       ▲
       └── Direct Admin Connection (DIRECT_DATABASE_URL) ──► CI/CD DDL Migrations ONLY
```

## 2. Driver & ORM Compatibility

Per official Cloudflare Hyperdrive documentation:
- **Supported Driver**: `node-postgres` (`pg >= 8.16.3`) paired with `drizzle-orm/node-postgres`.
- **Unsupported Driver**: `postgres` (`Postgres.js`) with Drizzle ORM over Hyperdrive is **not supported** by Cloudflare and must not be used.
- **Required Worker Flag**: `"compatibility_flags": ["nodejs_compat"]` in `apps/api/wrangler.jsonc`.
- **Connection Scoping**: Because Cloudflare Workers isolate request contexts, every request instantiates its `pg.Pool` / `pg.Client` using `env.HYPERDRIVE_NO_CACHE.connectionString` (or `env.HYPERDRIVE_CACHED.connectionString`) inside the request lifecycle and releases it upon completion.

## 3. Dual Hyperdrive Binding Strategy (Cache Safety Policy)

Hyperdrive caches read queries at the wire protocol level and **does not automatically invalidate cached reads when writes occur**. To prevent stale authorization or financial double-spend bugs, StackMate's authoritative binding is `HYPERDRIVE_NO_CACHE` pointing at the Supabase database. A second, cached binding (`HYPERDRIVE_CACHED`) is optional and is NOT bound on staging (removed 2026-12-08 — it pointed at the dropped Neon database); if ever re-added it must point at the same Supabase database:

| Binding Name | Caching Mode | Allowed Queries |
| :--- | :--- | :--- |
| `HYPERDRIVE_NO_CACHE` | `--caching-disabled` | Authentication, sessions, RBAC, orders, coupons, manual payment submissions, payment verification, subscriptions, licenses, idempotency locks, audit logs, webhook outbox, and all `INSERT`/`UPDATE`/`DELETE` transactions. |
| `HYPERDRIVE_CACHED` | `--caching-enabled --max-age=60 --swr=15` | Public, unauthenticated product/plan/price catalog queries (`GET /api/v1/public/sites/:siteKey/catalog`) where up to 60 seconds of staleness is acceptable. |

### Provisioning Commands

```bash
# 1. Create the uncached primary Hyperdrive binding (used for all writes & sensitive reads)
npx wrangler hyperdrive create stackmate-db-no-cache \
  --connection-string="postgres://user:password@db.example.supabase.co:5432/postgres?sslmode=require" \
  --caching-disabled

# 2. Create the cached Hyperdrive binding (used strictly for public catalog reads)
npx wrangler hyperdrive create stackmate-db-cached \
  --connection-string="postgres://user:password@db.example.supabase.co:5432/postgres?sslmode=require" \
  --caching-enabled \
  --max-age=60 \
  --swr=15
```

Update the resulting Hyperdrive IDs in `apps/api/wrangler.jsonc`.

## 4. Transaction & Locking Discipline Under Hyperdrive Transaction Pooling

Hyperdrive pools connections in **transaction mode**:
1. Never issue session-level `SET` statements outside a `BEGIN ... COMMIT` block expecting them to persist across queries.
2. Never use session-level PostgreSQL advisory locks (`pg_advisory_lock`); always use transaction-scoped locks (`pg_advisory_xact_lock`) or explicit row-level locking (`SELECT ... FOR UPDATE` / `FOR UPDATE SKIP LOCKED`) inside an explicit database transaction (`withTransaction()`).
3. Keep transactions short and deterministic. Never perform external HTTP requests (such as Meta CAPI calls or outbound webhooks) while holding a database transaction open—insert an `outbox_events` row inside the transaction and dispatch it asynchronously via the outbox worker.

## 5. Cloudflare Plan Limits & Operational Monitoring

- **Workers Free Plan**: Hyperdrive allows **100,000 queries per day** (resets daily at `00:00 UTC`), counting both cached and uncached `SELECT`, `INSERT`, `UPDATE`, `DELETE`, and `DDL` statements.
- **Workers Paid Plan ($5/month)**: Hyperdrive includes **unlimited queries** at no additional per-query cost.
- **Production Recommendation**: Use Workers Paid plan before onboarding high-frequency WordPress plugin license heartbeat traffic.

## 6. Query Accounting & Free-Quota Budget (2026-12-18)

Owner rule: **free plan only — never paid**. The 100k/day quota is
shared by production + staging (one account). Observed burn:
2026-12-17 full day 37.93k (prod 33.12k, staging 4.81k) with
near-zero real users; at 01:34 UTC that day the total was only
3,909, so ~34k burned after the cron fix deployed — per-request
overhead, not idle cron, dominated. 2026-12-18 partial: 6,467 by
06:13 UTC. Idle cron model: 2,736/day before this fix, 1,656/day
after (`scripts/resource-budget.mjs`, CI-guarded ≤5,000/day).

Per-path statement counts (warm isolate, leased connection;
`getSession` = Better Auth session lookup, 1–2):

| Path | Before | After | What changed |
| :--- | ---: | ---: | :--- |
| `GET /health` | 0 | 0 | already store-free |
| `GET /ready`, `/setup-status` | 1 | 1 | single probe |
| Cron idle base tick | 7 | 4 | targeted store, no full load/fingerprint, no close ROLLBACK |
| Cron hourly tick | 17 | 11 | retention cleanup 4 DELETEs → 1 CTE statement |
| Licence validate | 5 | 3 | heartbeat UPDATE throttled to hourly; close probe dropped |
| Public signing-keys | 5 | 3 | targeted + deferred key resolution |
| Logo / logo-dark / manifest | 4 | 1 | targeted (was full ~65-table load) |
| Admin avatar | ~10 | ~5 | principal avatar_url, targeted |
| Admin targeted list | ~8–12 | ~5–8 | principal 3→1, auth-config miss 3→1, close probe dropped |
| Dashboard / detail (full load) | ~9–13 | ~5–7 | deferred signing fingerprint, principal 3→1 |
| Mutation (`withTransaction`) | +~6 | +~6 | BEGIN/SET LOCAL/lock/load/persist/COMMIT, unchanged |

Remaining per-authenticated-request floor: lease ROLLBACK probe
(socket validation + inherited-transaction clear), Better Auth
session lookup, 1 principal statement, 1 rate-limit upsert, plus
handler queries. Removing the rate-limit upsert or session lookup
would weaken security and was deliberately not done.

Expected daily at 2026-12-17 traffic levels: ~35k usage queries
at ~40% lower per-request cost ≈ 21k + 1.7k idle ≈ **~23k/day**,
well inside the 100k free quota. This is an estimate from
statement counts, not a measurement — verify against the
Hyperdrive dashboard after deploy (staging first, build-once).

### Deep-cut batch A (2026-12-19, Boss-approved "sap morbe lathi bhangbe na")

Observed after the 2026-12-18 fix: 2026-12-18 full UTC 29.94k
(prod 25.58k + staging 4.36k, includes pre-fix morning + licence
test traffic); 2026-12-19 partial 4,025 by 04:24 UTC. Quota-safe
but above the 5,000/day guard — per-request overhead (4 statements
before the handler: lease probe + session + principal + rate-limit)
times SPA call count dominates; the full-state load is already ONE
statement, so targeted SQL for dashboard/detail saves bytes, not
count, and was not sold as a quota cut.

Safe cuts shipped (no auth/rate-limit weakening):
- Principal resolution skipped on non-admin/non-GraphQL paths
  (handlers there never read it; /api/auth fallback resolves its
  own): signed-in public/meta/licence calls save 2–3 statements.
- Avatar `private, max-age=86400, immutable` (content-addressed
  ?k= key): saves the 4-statement revalidation per page load.
- Licence detail uses embedded activations: saves one ~7-statement
  list call per detail view.
- Dashboard stream respects the 30s staleTime contract: saves
  5 statements per remount/range-return within 30s.

Deliberately NOT done (security floor / live-bug history): lease
ROLLBACK probe removal, rate-limit sampling, principal caching,
session cookie-cache — revocation/staleness or dead-socket risk
outweighs the saving at current volume. Next candidates if burn
stays above guard on a clean day: merge targeted lists into one
statement (window count + json_agg), merge admin rate-limit into
the principal statement, cron lease/outbox statement combining.

### Trigger-drift self-throttle (2026-12-22)

Observed: 2026-12-19 UTC 23.52k combined; 2026-12-21 UTC 22.35k
(prod 17.98k + staging 4.37k) — Batch B barely moved the total.
Staging has near-zero users and an hourly cron model of 264/day, yet
burns 4.37k/day ≈ every-minute tick x ~3 statements. Root cause
class: deployed Worker triggers are not reconciled by the build-once
release (`wrangler versions upload` never touches triggers), and a
Workers Builds git deploy can reset them, so the deployed schedule
can silently differ from wrangler.jsonc. Fix in code, not dashboard:
`cronTickAllowed` gates the scheduled handler BEFORE store creation
(staging minute 0 only, other envs minute % 5 === 0; manual/test
invocations unaffected), so trigger drift costs zero queries on
off-schedule ticks. Idle ceiling is now the modelled ~1.7k/day
regardless of deployed triggers. `/api/v1/ready` probe verdict is
cached per isolate 30s (5s not-ready) so uptime pollers cannot burn
1 query per poll; fresh deploy isolates still probe live.
Licence validate remains 3 statements (leased-socket probe +
rate-limit upsert + one lookup; heartbeat hourly) — rate-limit and
probe are security/reliability floor, not cut. Dashboard SPA has no
interval polling. Remaining prod burn is request volume x per-request
floor; verify next full UTC day after release.
