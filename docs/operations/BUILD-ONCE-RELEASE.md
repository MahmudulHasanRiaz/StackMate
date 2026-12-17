# Build-once release runbook

Boss decision 2026-12-18: build once, deploy anywhere. The same
code must never be built twice for staging and production, and
the production artifact must be the exact artifact staging tested.

## Branch flow (simplified)

- **One long-lived branch: `main`.** Feature branches merge into
  `main` and are deleted. There is no `staging` branch anymore —
  staging is an *environment*, not a branch.
- GitHub environments `staging` and `production` both deploy from
  `main` only (environment deployment-branch policy: `main`), each
  with required-reviewer approval.

## Release flow — Actions → "Release (build once)"

1. Run workflow from `main`, type `release`, leave
   *promote_production* on (turn it off for a staging-only proof).
2. **Build job (once):** full gates — validate, migration check,
   OpenAPI, lint, typecheck, unit tests, Postgres integration
   tests — then `scripts/build-release.mjs` builds the admin SPA
   and the minified Worker bundle **once** into a checksum-manifest
   artifact (`release/`, retained 7 days).
3. **Staging job** (approve `staging` environment): downloads the
   artifact, verifies checksums + commit, guards the staging DB
   URL, pre-deploy backup, migrations, then uploads a Worker
   **version** from the prebuilt bundle (`wrangler versions upload
   --no-bundle`) with staging vars/secrets from the GitHub
   `staging` environment inside the version, promotes it to 100%,
   and smoke-tests health/ready/admin/noindex.
4. **Production job** (approve `production` environment): same
   steps with the **same artifact** — no rebuild, no re-test.
   Production vars/secrets come from the GitHub `production`
   environment.

Why version IDs differ: a Cloudflare Worker version captures
bindings, and staging/production are different Workers
(`stackmate-api-staging` / `stackmate-api`) with different
Hyperdrive, R2, vars, and secrets. The code + admin asset bytes
are identical, proven by the artifact checksum manifest verified
in both jobs. Each job summary records the deployed version ID
and the previous version ID (the exact rollback target).

Secrets land atomically inside the version via a temp
`--secrets-file` (0600, deleted after upload, values never
printed). There is no post-deploy secret sync creating a second
version. Plain vars (`APP_ENV`, `CANONICAL_HOST`, `R2_BUCKET_NAME`,
optional `REDIRECT_HOSTS`) come from each GitHub environment;
`CANONICAL_HOST` derives from the environment API URL var when
not set explicitly.

Cron triggers and routes/domains are Worker-level, not version
level: `versions upload` does not change them. The existing
crons (production `*/5`, staging hourly, resource-budget guarded)
stay as deployed. If a cron schedule ever changes in
`wrangler.jsonc`, apply it deliberately with
`wrangler triggers deploy --dry-run --show-diff` first, review
the diff (routes/domains included), then deploy triggers — never
blindly in the release workflow.

## Rollback — Actions → "Rollback Worker version"

1. Copy the exact `previous_version_id` from the Release run
   summary (or Cloudflare dashboard → Worker → Deployments).
2. Run workflow from `main`: choose environment, paste version
   ID, type the environment name again to confirm, approve the
   environment.
3. The previous version is deployed at 100% and smoke-tested.

Rollback changes code/config only. Database migrations are never
rolled back: expand-contract migrations keep the previous version
compatible with the expanded schema. If data itself is wrong,
use a corrective forward migration or the backup restore
procedure — never a destructive down-migration.

Safe rollback test (staging): after a release, roll staging back
to its `previous_version_id`, confirm smoke + dashboard, then run
Release again (or roll forward to the newer version ID) to return
staging to current. Production rollback is incident-only.

## Environment setup checklist

Both GitHub environments (`staging`, `production`):

- Required reviewer: owner. Deployment branches: `main` only.
- Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `ENCRYPTION_KEY_V1`, `BETTER_AUTH_SECRET`,
  `LICENSE_VERIFIER_SECRET`, `CHECKOUT_TOKEN_SECRET`
  (`SETUP_TOKEN` only during bootstrap), database URL
  (`STAGING_DIRECT_DATABASE_URL` / `DIRECT_DATABASE_URL`,
  session-mode Supabase pooler), optional
  `BACKUP_ENCRYPTION_PASSWORD`.
- Variables: API URL (`STACKMATE_STAGING_API_URL` /
  `STACKMATE_API_URL`), `BACKUP_R2_BUCKET`; optional
  `CANONICAL_HOST`, `R2_BUCKET_NAME`, `REDIRECT_HOSTS`.
