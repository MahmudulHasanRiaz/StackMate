# ADR-0015: Licence Domain Restriction

- Status: accepted (Boss spec, 2026-12-19)
- Migration: `0038_license_domain_restriction.sql`
- Tests: `apps/api/test/license-domain-restriction.test.ts` (unit + Postgres)

## Context

A licence had an activation-seat limit but no domain restriction: one
key could activate on any number of distinct domains up to the seat
limit, and validation never checked the calling domain. Boss ordered
per-licence domain restriction with optional pre-registration,
first-N auto-registration, admin add/remove/change/reset, and
enforcement on both activation and validation.

## Decision

- `licenses.max_domains` (1..10000): max distinct domains per
  licence. Default = `activation_limit` everywhere it is not set
  explicitly (order-issued licences, manual grants, and the 0038
  backfill for existing licences — LIC-40001 with activation limit 1
  gets `max_domains = 1`). The 10000 unlimited-activation sentinel
  maps to 10000 domains.
- `license_domains(license_id, domain_normalized, source)` with
  `source IN ('pre_registered', 'auto')` and a unique
  `(license_id, domain_normalized)` constraint.
- Mode is derived, never stored: any `pre_registered` row locks the
  licence to exactly the registered set (nothing auto-registers;
  existing auto rows stay valid). With no pre-registered row, the
  first `max_domains` activation domains auto-register (`auto`) and
  the next domain is blocked. Removing the last pre-registered
  domain returns the licence to auto mode.
- Activation auto-registers inside the writer-serialized transaction
  (advisory lock), unique constraint as backstop — concurrent first
  activations cannot overshoot `max_domains`. Validation NEVER
  auto-registers; it enforces the registered set on both the legacy
  and targeted (one-statement) paths.
- Errors: `DOMAIN_LIMIT_REACHED` (409, auto mode full),
  `DOMAIN_NOT_REGISTERED` (403, locked licence or validate from an
  unregistered domain), `DOMAIN_NOT_ALLOWED` (422, malformed domain).
  Error details carry `domain`, `registered_count`, `max_domains`,
  `mode`.
- Normalization (`normalizeInstallationDomain`): hostname only;
  scheme/path/port/query/fragment/trailing dot stripped; lowercase;
  IDN to punycode; one leading `www.` stripped so
  `www.example.com == example.com`. Every other subdomain
  (`staging.example.com`) is its own domain. Embedded credentials,
  non-http(s) schemes, whitespace/control characters, underscores,
  bad labels, numeric TLDs and single labels (except `localhost`)
  are rejected. IP literals are canonicalized by the URL parser.
- Development hosts — `localhost`, `*.localhost`, `127.0.0.0/8`,
  `::1`, `*.local`, `*.test` — never consume a slot, are never
  stored, and are always allowed (even locked/full). This is
  host-based only: claiming `environment=development` on a real
  domain still counts it, and a staging subdomain counts as its own
  domain. Non-loopback IP literals count as domains.
- No `site_url` makes no domain claim: in auto mode it passes and
  consumes no slot (desktop/no-domain products keep working); on a
  locked licence it fails `DOMAIN_NOT_REGISTERED` — a locked licence
  must prove its domain. A known installation's recorded domain is
  used as the fallback claim. Clients must always send `site_url`
  (integration guide); omitting it in auto mode is the documented
  residual bypass, accepted for compatibility — pre-registration is
  the strict lock.
- Deactivating an installation does not free its domain slot; admin
  remove/reset does. Reset clears only `auto` rows. Admin change
  renames a row (becomes `pre_registered`) and rewrites matching
  activation records. `max_domains` cannot be lowered below the
  registered count (remove domains first).
- Admin API (`licenses.read` / `licenses.manage`):
  `GET|POST /admin/licenses/:id/domains`,
  `PATCH|DELETE /admin/licenses/:id/domains/:domainId`,
  `POST /admin/licenses/:id/domains/reset`,
  `PATCH /admin/licenses/:id/domain-limit`. Manual grant accepts
  `max_domains` + `domains[]`. Every mutation and every
  auto-registration writes an audit log row
  (`licensing.domain.*`). Blocked attempts are not audit-logged
  (validate hot path / transaction rollback); the error response is
  the record.
- Activate/validate responses and entitlement-token claims gain
  additive `domain` + `domain_usage {registered_count, max_domains,
  mode}`.
- Migration safety: expand-only (old code ignores new column/table;
  column default 1 covers old-code inserts in the
  migration-before-code window). Existing licences backfill
  `max_domains = activation_limit` and seed `auto` rows from
  distinct domains on active activations (normalized, dev hosts
  skipped), so running installations keep validating after deploy.
  New table gets RLS deny-all + grant revokes like 0034.

## Consequences

- A customer moving domains with all slots full needs an admin
  remove/reset (or a higher `max_domains`) before the new domain
  activates — by design; the error message says so.
- Validate from a moved domain fails until the client activates
  from that domain (auto mode with a free slot) or an admin acts.
- Rollback is code-only safe: dropping the feature means ignoring
  `license_domains`; no data is destroyed by the migration.
