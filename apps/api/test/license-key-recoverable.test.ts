/**
 * Recoverable licence key (Boss 2026-12-18): encrypted-at-rest storage,
 * audited reveal/copy, regenerate invalidates the old key on the same
 * licence, legacy hashed-only rows are not recoverable until regenerated.
 */
import { describe, it, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SUPER_ACTOR } from "./customer-order-helpers.ts";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import {
  activateLicenseInstallation,
  createManualLicenseGrantByAdmin,
  regenerateLicenseKeyByAdmin,
  revealLicenseKeyByAdmin,
} from "../src/modules/licensing/service.ts";
import type { AppError } from "../src/shared/errors.ts";

const VERIFIER_SECRET = "test-verifier-secret-0123456789abcdef";
const ENCRYPTION_SECRET = "test-encryption-secret-0123456789";
const NOW = new Date().toISOString();

describe("Recoverable licence key", () => {
  let store: StackMateDataStore;
  let productId: string;
  let customerId: string;

  beforeEach(() => {
    store = new StackMateDataStore();
    productId = randomUUID();
    customerId = randomUUID();
    store.state.products.push({
      id: productId,
      code: "TESTPROD",
      slug: "testprod",
      name: "Test Product",
      description: null,
      product_type: "wordpress_plugin",
      fulfillment_type: "software_license",
      distribution_channels: ["wordpress"],
      default_activation_limit: 2,
      offline_grace_hours: 72,
      status: "active",
      website_url: null,
      documentation_url: null,
      created_by_user_id: SUPER_ACTOR.user.id,
      created_at: NOW,
      updated_at: NOW,
    } as never);
    store.state.customers.push({
      id: customerId,
      customer_number: "CUS-1001",
      customer_type: "person",
      name: "Key Customer",
      email: "key@example.com",
      normalized_email: "key@example.com",
      phone: null,
      normalized_phone: null,
      whatsapp: null,
      credit_balance_minor: 0,
      company_name: null,
      website: null,
      country_code: "BD",
      status: "active",
      registration_source: "admin",
      notes: null,
      created_at: NOW,
      updated_at: NOW,
    } as never);
  });

  async function grant() {
    return createManualLicenseGrantByAdmin(
      store,
      SUPER_ACTOR,
      {
        customer_id: customerId,
        product_id: productId,
        activation_limit: 2,
        reason: "recoverable key test",
        entitlements: {},
      },
      VERIFIER_SECRET,
      "test:key-grant",
      ENCRYPTION_SECRET
    );
  }

  it("stores ciphertext only and reveal returns the issued key with audit", async () => {
    const granted = await grant();
    const row = store.state.licenses.find((l) => l.id === granted.license.id)!;
    assert.ok(row.license_key_ciphertext);
    assert.ok(!row.license_key_ciphertext!.includes(granted.issued_license_key_once));
    assert.ok(!JSON.stringify(store.state.audit_logs).includes(granted.issued_license_key_once));

    const revealed = await revealLicenseKeyByAdmin(
      store,
      SUPER_ACTOR,
      row.id,
      ENCRYPTION_SECRET,
      "test:key-reveal"
    );
    assert.equal(revealed.license_key, granted.issued_license_key_once);
    assert.ok(row.license_key_last_revealed_at);
    assert.ok(
      store.state.audit_logs.some((a) => a.action === "licensing.license.key_revealed")
    );
    assert.ok(!JSON.stringify(store.state.audit_logs).includes(granted.issued_license_key_once));
  });

  it("legacy hashed-only key is not recoverable until regenerated", async () => {
    const granted = await grant();
    const row = store.state.licenses.find((l) => l.id === granted.license.id)!;
    row.license_key_ciphertext = null;
    await assert.rejects(
      revealLicenseKeyByAdmin(store, SUPER_ACTOR, row.id, ENCRYPTION_SECRET, "test:legacy"),
      (err: AppError) => err.code === "LICENSE_KEY_NOT_RECOVERABLE" && err.statusCode === 409
    );
  });

  it("regenerate keeps licence/customer, old key fails, new key activates and reveals", async () => {
    const granted = await grant();
    const oldKey = granted.issued_license_key_once;
    const regenerated = await regenerateLicenseKeyByAdmin(
      store,
      SUPER_ACTOR,
      granted.license.id,
      VERIFIER_SECRET,
      ENCRYPTION_SECRET,
      "test:key-regen"
    );
    assert.equal(regenerated.license.id, granted.license.id);
    assert.equal(regenerated.license.customer_id, customerId);
    assert.notEqual(regenerated.issued_license_key_once, oldKey);
    assert.ok(regenerated.license.license_key_regenerated_at);
    assert.ok(
      store.state.audit_logs.some((a) => a.action === "licensing.license.key_regenerated")
    );

    await assert.rejects(
      activateLicenseInstallation(
        store,
        {
          license_key: oldKey,
          product_code: "TESTPROD",
          installation_id: "old-install",
          environment: "production",
        },
        { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://api.test.example", requestId: "t" }
      ),
      (err: AppError) => err.code === "LICENSE_INVALID"
    );
    const activated = await activateLicenseInstallation(
      store,
      {
        license_key: regenerated.issued_license_key_once,
        product_code: "TESTPROD",
        installation_id: "new-install",
        environment: "production",
      },
      { verifierSecret: VERIFIER_SECRET, issuerUrl: "https://api.test.example", requestId: "t" }
    );
    assert.equal(activated.valid, true);

    const revealed = await revealLicenseKeyByAdmin(
      store,
      SUPER_ACTOR,
      granted.license.id,
      ENCRYPTION_SECRET,
      "test:key-reveal-2"
    );
    assert.equal(revealed.license_key, regenerated.issued_license_key_once);
  });

  it("non-admin actor cannot reveal or regenerate", async () => {
    const granted = await grant();
    const noPerm = {
      ...SUPER_ACTOR,
      permissions: [],
      role: "viewer",
    } as never;
    await assert.rejects(
      revealLicenseKeyByAdmin(store, noPerm, granted.license.id, ENCRYPTION_SECRET, "t")
    );
    await assert.rejects(
      regenerateLicenseKeyByAdmin(
        store,
        noPerm,
        granted.license.id,
        VERIFIER_SECRET,
        ENCRYPTION_SECRET,
        "t"
      )
    );
  });
});
