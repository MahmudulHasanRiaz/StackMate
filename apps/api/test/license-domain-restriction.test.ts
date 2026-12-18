/**
 * Licence domain restriction (0038, Boss 2026-12-19).
 *
 * Semantics under test (see ADR-0015):
 * - max_domains per licence, default = activation_limit.
 * - Pre-registered domains lock the licence: only those activate /
 *   validate, nothing auto-registers, no site_url fails.
 * - No pre-registered domains: first max_domains activation domains
 *   auto-register, the next domain is blocked
 *   (DOMAIN_LIMIT_REACHED on activate, DOMAIN_NOT_REGISTERED on
 *   validate). Validate never auto-registers.
 * - www.example.com == example.com; staging.example.com is its own
 *   domain; localhost / *.local / *.test / loopback never consume a
 *   slot and are always allowed.
 * - Admin add/remove/change/reset/limit, all audit-logged.
 * - Normalization: scheme/path/port/trailing-dot stripped, IDN to
 *   punycode, credentials/non-http schemes/bad labels rejected.
 */
import { describe, it, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  isDevelopmentDomain,
  normalizeInstallationDomain,
} from "../../../packages/contracts/src/index.ts";
import { SUPER_ACTOR } from "./customer-order-helpers.ts";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import {
  activateLicenseInstallation,
  addLicenseDomainByAdmin,
  createManualLicenseGrantByAdmin,
  removeLicenseDomainByAdmin,
  resetLicenseDomainsByAdmin,
  updateLicenseDomainByAdmin,
  updateLicenseDomainLimitByAdmin,
  validateLicenseInstallation,
  validateLicenseInstallationTargeted,
} from "../src/modules/licensing/service.ts";
import type { AppError } from "../src/shared/errors.ts";

const VERIFIER_SECRET = "domain-test-verifier-secret";
const ENCRYPTION_SECRET = "a".repeat(64);
const NOW = new Date().toISOString();
const code = (expected: string) => (err: AppError) => err.code === expected;

describe("domain normalization", () => {
  it("strips scheme, www, port, path, query and trailing dot; lowercases", () => {
    assert.equal(
      normalizeInstallationDomain("HTTPS://WWW.Example.COM.:8443/wp-admin/?x=1#y"),
      "example.com"
    );
    assert.equal(normalizeInstallationDomain("example.com/path"), "example.com");
    assert.equal(normalizeInstallationDomain("staging.example.com"), "staging.example.com");
    assert.equal(normalizeInstallationDomain("www.staging.example.com"), "staging.example.com");
  });

  it("converts IDN to punycode so look-alikes never alias ASCII", () => {
    const idn = normalizeInstallationDomain("https://münchen.example");
    assert.ok(idn.startsWith("xn--"), idn);
    assert.notEqual(idn, "munchen.example");
  });

  it("canonicalizes IP literals and keeps loopback recognizable", () => {
    assert.equal(normalizeInstallationDomain("http://0x7f.1:8080/"), "127.0.0.1");
    assert.equal(normalizeInstallationDomain("http://[::1]:8080/"), "::1");
    assert.equal(normalizeInstallationDomain("https://203.0.113.7/"), "203.0.113.7");
  });

  it("rejects credentials, non-http schemes, bad labels and bare labels", () => {
    for (const bad of [
      "https://user:pass@example.com/",
      "ftp://example.com/",
      "https://exa_mple.com/",
      "https://-example.com/",
      "https://example..com/",
      "https://example.123/",
      "intranet",
      "https://exa mple.com/",
      "",
    ]) {
      assert.throws(() => normalizeInstallationDomain(bad), /Invalid domain/, bad);
    }
  });

  it("classifies development hosts", () => {
    for (const dev of ["localhost", "shop.localhost", "127.0.0.1", "127.1.2.3", "::1", "a.local", "a.test"]) {
      assert.equal(isDevelopmentDomain(dev), true, dev);
    }
    for (const real of ["example.com", "staging.example.com", "203.0.113.7", "192.168.1.5"]) {
      assert.equal(isDevelopmentDomain(real), false, real);
    }
  });
});

describe("licence domain restriction", () => {
  let store: StackMateDataStore;
  let productId: string;
  let customerId: string;

  beforeEach(() => {
    store = new StackMateDataStore();
    productId = randomUUID();
    customerId = randomUUID();
    store.state.products.push({
      id: productId, code: "TESTPROD", slug: "testprod", name: "Test Product",
      description: null, product_type: "wordpress_plugin",
      fulfillment_type: "software_license", distribution_channels: ["wordpress"],
      default_activation_limit: 2, offline_grace_hours: 72, status: "active",
      website_url: null, documentation_url: null,
      created_by_user_id: SUPER_ACTOR.user.id, created_at: NOW, updated_at: NOW,
    } as never);
    store.state.customers.push({
      id: customerId, customer_number: "CUS-1001", customer_type: "person",
      name: "Domain Customer", email: "domain@example.com",
      normalized_email: "domain@example.com", phone: null, normalized_phone: null,
      whatsapp: null, credit_balance_minor: 0, company_name: null, website: null,
      country_code: "BD", status: "active", registration_source: "admin",
      notes: null, created_at: NOW, updated_at: NOW,
    } as never);
  });

  async function grant(extra: Record<string, unknown> = {}) {
    const granted = await createManualLicenseGrantByAdmin(
      store, SUPER_ACTOR,
      {
        customer_id: customerId, product_id: productId, activation_limit: 3,
        reason: "domain restriction test", entitlements: {}, ...extra,
      },
      VERIFIER_SECRET, "test:domain-grant", ENCRYPTION_SECRET
    );
    const id = granted.license.id;
    // withTransaction replaces state objects; proxy to the live row.
    const license = new Proxy(granted.license, {
      get: (_t, prop) =>
        Reflect.get(store.state.licenses.find((l) => l.id === id)!, prop),
      set: (_t, prop, value) =>
        Reflect.set(store.state.licenses.find((l) => l.id === id)!, prop, value),
    });
    return { license, key: granted.issued_license_key_once };
  }

  const activate = (key: string, installation: string, siteUrl?: string) =>
    activateLicenseInstallation(
      store,
      {
        license_key: key, product_code: "TESTPROD", installation_id: installation,
        ...(siteUrl ? { site_url: siteUrl } : {}),
      },
      { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://sm.example", requestId: "test:activate" }
    );

  const validate = (key: string, installation: string, siteUrl?: string) =>
    validateLicenseInstallationTargeted(
      store,
      {
        license_key: key, product_code: "TESTPROD", installation_id: installation,
        ...(siteUrl ? { site_url: siteUrl } : {}),
      },
      { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://sm.example" }
    );


  it("defaults max_domains to activation_limit and auto-registers first N", async () => {
    const { license, key } = await grant({ activation_limit: 10, max_domains: 2 });
    assert.equal(license.max_domains, 2);
    const def = await grant({ activation_limit: 2 });
    assert.equal(def.license.max_domains, 2);
    assert.equal(license.domains.length, 0);

    const first = await activate(key, "install-1", "https://www.alpha.example.com/shop");
    assert.equal(first.domain, "alpha.example.com");
    assert.deepEqual(first.domain_usage, { registered_count: 1, max_domains: 2, mode: "auto" });

    // www == apex: same domain, no second slot.
    await activate(key, "install-2", "https://alpha.example.com/");
    assert.equal(license.domains.length, 1);

    // Staging subdomain is its own domain (second slot).
    await activate(key, "install-3", "https://staging.alpha.example.com/");
    assert.equal(license.domains.length, 2);

    // Next domain blocked with the clear code.
    await assert.rejects(
      activate(key, "install-4", "https://beta.example.com/"),
      (err: AppError) =>
        err.code === "DOMAIN_LIMIT_REACHED" && err.statusCode === 409 &&
        (err.details as { domain?: string })?.domain === "beta.example.com"
    );
    assert.equal(license.domains.length, 2);
    assert.ok(
      store.state.audit_logs.some((a) => a.action === "licensing.domain.auto_registered")
    );
  });

  it("validate passes registered, fails unregistered, never auto-registers", async () => {
    const { license, key } = await grant({ activation_limit: 2, max_domains: 1 });
    await activate(key, "install-1", "https://alpha.example.com/");
    const ok = await validate(key, "install-1", "https://www.alpha.example.com/");
    assert.equal(ok.domain, "alpha.example.com");
    // No site_url: falls back to the activation's recorded domain.
    const fallback = await validate(key, "install-1");
    assert.equal(fallback.domain, "alpha.example.com");
    // Moved domain: validate fails even though a seat is free.
    await assert.rejects(validate(key, "install-1", "https://moved.example.com/"), code("DOMAIN_NOT_REGISTERED"));
    assert.equal(license.domains.length, 1);
    // Legacy validate path enforces identically.
    await assert.rejects(
      validateLicenseInstallation(
        store,
        { license_key: key, product_code: "TESTPROD", installation_id: "install-1", site_url: "https://moved.example.com/" },
        { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://sm.example" }
      ),
      code("DOMAIN_NOT_REGISTERED")
    );
  });

  it("pre-registered domains lock the licence and never auto-add", async () => {
    // 3 entries dedupe to 2 (www == apex), fitting max_domains 2.
    const { license: lic, key } = await grant({
      activation_limit: 3, max_domains: 2,
      domains: ["https://www.locked.example.com/path", "locked.example.com", "shop.locked.example.com"],
    });
    assert.equal(lic.domains.length, 2);
    assert.ok(lic.domains.every((d) => d.source === "pre_registered"));

    await activate(key, "install-1", "https://locked.example.com/");
    await assert.rejects(
      activate(key, "install-2", "https://other.example.com/"),
      code("DOMAIN_NOT_REGISTERED")
    );
    // Locked licence must prove its domain: no site_url fails.
    await assert.rejects(activate(key, "install-3"), code("DOMAIN_NOT_REGISTERED"));
    await assert.rejects(validate(key, "install-1", "https://other.example.com/"), code("DOMAIN_NOT_REGISTERED"));
    assert.equal(lic.domains.length, 2);
  });

  it("manual grant rejects pre-registered overflow and dev hosts", async () => {
    await assert.rejects(
      grant({ max_domains: 1, domains: ["a.example.com", "b.example.com"] }),
      code("DOMAIN_LIMIT_REACHED")
    );
    await assert.rejects(grant({ domains: ["localhost"] }), code("VALIDATION_ERROR"));
    await assert.rejects(grant({ domains: ["https://user:pass@example.com/"] }), code("DOMAIN_NOT_ALLOWED"));
  });

  it("development hosts never consume a slot, even when locked/full", async () => {
    const { license, key } = await grant({ activation_limit: 10, max_domains: 1, domains: ["locked.example.com"] });
    for (const [i, url] of [
      "http://localhost:8080/", "http://shop.localhost/", "http://127.0.0.1:3000/",
      "http://[::1]/", "http://dev.local/", "https://site.test/",
    ].entries()) {
      const res = await activate(key, `dev-install-${i}`, url);
      assert.equal(res.domain_usage.registered_count, 1, url);
    }
    assert.equal(license.domains.length, 1);
    const ok = await validate(key, "dev-install-0", "http://localhost:9999/");
    assert.equal(ok.valid, true);
  });

  it("no site_url in auto mode consumes no slot (documented claim rule)", async () => {
    const { license, key } = await grant({ activation_limit: 2, max_domains: 1 });
    const res = await activate(key, "install-1");
    assert.equal(res.domain, null);
    assert.equal(license.domains.length, 0);
    const ok = await validate(key, "install-1");
    assert.equal(ok.domain, null);
  });

  it("admin add/change/remove/reset/limit with audit", async () => {
    const { license, key } = await grant({ activation_limit: 10, max_domains: 2 });
    await activate(key, "install-1", "https://alpha.example.com/");
    await activate(key, "install-2", "https://beta.example.com/");
    assert.equal(license.domains.length, 2);

    // Full: admin add blocked until limit raised or a domain removed.
    await assert.rejects(
      addLicenseDomainByAdmin(store, SUPER_ACTOR, license.id, { domain: "gamma.example.com" }, "test:add"),
      code("DOMAIN_LIMIT_REACHED")
    );
    // Limit cannot drop below registered count.
    await assert.rejects(
      updateLicenseDomainLimitByAdmin(store, SUPER_ACTOR, license.id, { max_domains: 1 }, "test:limit"),
      code("CONFLICT")
    );
    const raised = await updateLicenseDomainLimitByAdmin(
      store, SUPER_ACTOR, license.id, { max_domains: 3 }, "test:limit"
    );
    assert.equal(raised.max_domains, 3);

    // Adding a pre-registered domain locks the licence (auto rows stay valid).
    const added = await addLicenseDomainByAdmin(
      store, SUPER_ACTOR, license.id, { domain: "https://www.gamma.example.com/x" }, "test:add"
    );
    assert.equal(added.mode, "pre_registered");
    assert.equal(added.registered_count, 3);
    await activate(key, "install-3", "https://alpha.example.com/");
    await assert.rejects(
      activate(key, "install-4", "https://delta.example.com/"),
      code("DOMAIN_NOT_REGISTERED")
    );
    await assert.rejects(
      addLicenseDomainByAdmin(store, SUPER_ACTOR, license.id, { domain: "gamma.example.com" }, "test:add"),
      code("CONFLICT")
    );

    // Change renames + locks; activation records follow.
    const alpha = license.domains.find((d) => d.domain_normalized === "alpha.example.com")!;
    const changed = await updateLicenseDomainByAdmin(
      store, SUPER_ACTOR, license.id, alpha.id, { domain: "alpha-new.example.com" }, "test:change"
    );
    assert.ok(changed.domains.some((d) => d.domain_normalized === "alpha-new.example.com" && d.source === "pre_registered"));
    assert.ok(license.activations.some((a) => a.domain_normalized === "alpha-new.example.com"));

    // Reset clears only auto rows (beta), keeps pre-registered.
    const reset = await resetLicenseDomainsByAdmin(store, SUPER_ACTOR, license.id, "test:reset");
    assert.deepEqual(reset.removed_domains, ["beta.example.com"]);
    assert.equal(reset.registered_count, 2);
    assert.equal(reset.mode, "pre_registered");

    // Removing every pre-registered domain returns to auto mode.
    for (const d of [...license.domains]) {
      await removeLicenseDomainByAdmin(store, SUPER_ACTOR, license.id, d.id, "test:remove");
    }
    assert.equal(license.domains.length, 0);
    const again = await activate(key, "install-5", "https://fresh.example.com/");
    assert.equal(again.domain_usage.mode, "auto");
    assert.equal(again.domain_usage.registered_count, 1);

    for (const action of [
      "licensing.domain.auto_registered", "licensing.domain.added",
      "licensing.domain.changed", "licensing.domain.removed",
      "licensing.domain.reset", "licensing.domain.limit_changed",
    ]) {
      assert.ok(store.state.audit_logs.some((a) => a.action === action), action);
    }
  });

  it("concurrent first activations cannot overshoot max_domains", async () => {
    const { license, key } = await grant({ activation_limit: 10, max_domains: 2 });
    const results = await Promise.allSettled(
      ["a.example.com", "b.example.com", "c.example.com", "d.example.com"].map((d, i) =>
        activate(key, `race-${i}`, `https://${d}/`)
      )
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
    assert.equal(license.domains.length, 2);
  });
});

/**
 * Postgres proof (skips without DATABASE_URL; CI integration step
 * runs it): domains persist through DrizzleStore diff-sync, the
 * unique constraint holds, targeted validate reads domains in its
 * one statement, and migration 0038 backfill/seed SQL is idempotent
 * (re-running it restores max_domains = activation_limit and seeds
 * auto domains from active activations).
 */
describe.skipIf(!process.env.DATABASE_URL)("licence domains (Postgres)", () => {
  it("persists, enforces and reseeds via migration 0038", async () => {
    const { setupTestDb, seedProduct, seedCustomer } = await import(
      "./customer-order-helpers.ts"
    );
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { store, adminClient, cleanup } = await setupTestDb("stackmate_test_domains");
    try {
      const { product, customer } = await store.withTransaction((state) => ({
        product: seedProduct(state, { code: "DOMPG" }),
        customer: seedCustomer(state),
      }));
      const granted = await createManualLicenseGrantByAdmin(
        store, SUPER_ACTOR,
        {
          customer_id: customer.id, product_id: product.id, activation_limit: 5,
          max_domains: 1, reason: "pg domain test", entitlements: {},
        },
        VERIFIER_SECRET, "test:pg-grant", ENCRYPTION_SECRET
      );
      const key = granted.issued_license_key_once;
      const act = (installation: string, url: string) =>
        activateLicenseInstallation(
          store,
          { license_key: key, product_code: "DOMPG", installation_id: installation, site_url: url },
          { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://sm.example", requestId: "test:pg" }
        );
      await act("pg-install-1", "https://www.pg.example.com/");
      await assert.rejects(act("pg-install-2", "https://other.example.com/"), code("DOMAIN_LIMIT_REACHED"));

      const rows = await adminClient.query(
        "SELECT domain_normalized, source FROM license_domains WHERE license_id = $1",
        [granted.license.id]
      );
      assert.deepEqual(rows.rows, [{ domain_normalized: "pg.example.com", source: "auto" }]);
      const licRow = await adminClient.query(
        "SELECT max_domains FROM licenses WHERE id = $1", [granted.license.id]
      );
      assert.equal(licRow.rows[0].max_domains, 1);

      // Unique (license_id, domain_normalized) backstop.
      await assert.rejects(
        adminClient.query(
          "INSERT INTO license_domains (id, license_id, domain_normalized, source) VALUES ($1, $2, 'pg.example.com', 'auto')",
          [randomUUID(), granted.license.id]
        ),
        /uq_license_domains_license_domain/
      );

      // Targeted validate on the Drizzle store enforces domains.
      const ok = await validateLicenseInstallationTargeted(
        store,
        { license_key: key, product_code: "DOMPG", installation_id: "pg-install-1", site_url: "https://pg.example.com/" },
        { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://sm.example" }
      );
      assert.equal(ok.domain, "pg.example.com");
      await assert.rejects(
        validateLicenseInstallationTargeted(
          store,
          { license_key: key, product_code: "DOMPG", installation_id: "pg-install-1", site_url: "https://moved.example.com/" },
          { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://sm.example" }
        ),
        code("DOMAIN_NOT_REGISTERED")
      );

      // Migration 0038 re-run: backfill + seed from active activation.
      await adminClient.query("DELETE FROM license_domains WHERE license_id = $1", [granted.license.id]);
      await adminClient.query("UPDATE licenses SET max_domains = 9 WHERE id = $1", [granted.license.id]);
      const migPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../db/migrations/0038_license_domain_restriction.sql"
      );
      await adminClient.query(await readFile(migPath, "utf8"));
      const reseeded = await adminClient.query(
        "SELECT domain_normalized, source FROM license_domains WHERE license_id = $1",
        [granted.license.id]
      );
      assert.deepEqual(reseeded.rows, [{ domain_normalized: "pg.example.com", source: "auto" }]);
      const backfilled = await adminClient.query(
        "SELECT max_domains, activation_limit FROM licenses WHERE id = $1", [granted.license.id]
      );
      assert.equal(backfilled.rows[0].max_domains, backfilled.rows[0].activation_limit);
    } finally {
      await cleanup();
    }
  }, 120_000);
});
