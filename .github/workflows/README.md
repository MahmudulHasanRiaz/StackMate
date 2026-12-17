# CI workflows

- `ci.yml` — gates on PRs to `main` and pushes to `main`/`feat/**`.
- `release.yml` — **Release (build once)**: build once from `main`,
  deploy the same artifact to staging, then promote to production.
- `rollback.yml` — roll one environment back to an exact previous
  Worker version.

Runbook: `docs/operations/BUILD-ONCE-RELEASE.md`. One long-lived
branch (`main`); staging is an environment, not a branch.
