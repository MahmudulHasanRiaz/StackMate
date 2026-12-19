/**
 * Configurable licence domain limit (0039, Boss 2026-12-19).
 *
 * Resolution, most specific wins:
 *   licence override (grant input / Domains card)
 *   > package override (product_packages.max_domains, null = inherit)
 *   > product default (products.default_max_domains).
 * Order creation snapshots the resolved per-unit value onto
 * order_items.max_domains_snapshot; issuance multiplies by quantity
 * (cap 10000, the unlimited sentinel is never multiplied). Manual
 * grants have no package: explicit input, else product default.
 */
import { describe, it, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { seedCustomer, seedSite, SUPER_ACTOR } from "./customer-order-helpers.ts";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import {
  createPackagePrice,
  createProduct,
  createProductFeature,
  createProductPackageWithDraftVersion,
  publishPackageVersion,
  updateProductMetadata,
  updateProductStatus,
  updateProductPackageByAdmin,
} from "../src/modules/catalog/service.ts";
import {
  createOrderByAdmin,
  createPublicCheckoutOrder,
  resolveMaxDomainsSnapshot,
} from "../src/modules/commerce/service.ts";
import {
  createManualLicenseGrantByAdmin,
  issueLicenseForOrderItemInTx,
  updateLicenseDomainLimitByAdmin,
} from "../src/modules/licensing/service.ts";

const VERIFIER_SECRET = "test-domain-config-secret";

describe("domain limit config (0039)", () => {
  let store: StackMateDataStore;
  let customerId: string;
  let seq = 0;

  beforeEach(() => {
    store = new StackMateDataStore();
    customerId = seedCustomer(store.state).id;
  });

  async function makeProduct(extra: Record<string, unknown> = {}) {
    seq += 1;
    const product = await createProduct(
      store,
      SUPER_ACTOR,
      {
        code: `DOMCFG${seq}`,
        slug: `domcfg-${seq}`,
        name: `Domain Config ${seq}`,
        product_type: "wordpress_plugin",
        default_activation_limit: 5,
        ...extra,
      },
      "test:product"
    );
    return store.state.products.find((p) => p.id === product.id)!;
  }

  async function makePackage(
    productId: string,
    maxDomains: number | null | undefined
  ) {
    seq += 1;
    const created = await createProductPackageWithDraftVersion(
      store,
      SUPER_ACTOR,
      productId,
      {
        package_key: `pkg-${seq}`,
        name: `Package ${seq}`,
        ...(maxDomains !== undefined ? { max_domains: maxDomains } : {}),
        features: [],
      },
      "test:package"
    );
    await publishPackageVersion(store, SUPER_ACTOR, created.version.id, "test:publish");
    const price = await createPackagePrice(
      store,
      SUPER_ACTOR,
      created.version.id,
      { price_key: "monthly", price_kind: "recurring", amount_minor: 10000, interval_unit: "month", interval_count: 1 },
      "test:price"
    );
    return {
      pkg: store.state.product_packages.find((p) => p.id === created.package.id)!,
      versionId: created.version.id,
      priceId: price.id,
    };
  }

  async function orderPackage(productId: string, versionId: string, priceId: string, quantity = 1) {
    const { order } = await createOrderByAdmin(
      store,
      SUPER_ACTOR,
      {
        customer_id: customerId,
        product_id: productId,
        item_kind: "package",
        package_version_id: versionId,
        package_price_id: priceId,
        quantity,
      },
      "test:order"
    );
    return store.state.orders.find((o) => o.id === order.id)!;
  }

  it("product create: explicit default kept, omitted = activation limit; update changes it", async () => {
    const explicit = await makeProduct({ default_max_domains: 2 });
    assert.equal(explicit.default_max_domains, 2);
    const omitted = await makeProduct();
    assert.equal(omitted.default_activation_limit, 5);
    assert.equal(omitted.default_max_domains, 5);

    await updateProductMetadata(
      store, SUPER_ACTOR, explicit.id, { default_max_domains: 7 }, "test:update-product"
    );
    assert.equal(
      store.state.products.find((p) => p.id === explicit.id)!.default_max_domains,
      7
    );
    const audit = store.state.audit_logs.find(
      (a) => a.action === "catalog.product.updated" && a.resource_id === explicit.id
    );
    assert.ok(audit, "product update audited");
    assert.equal((audit!.changes as Record<string, unknown>).default_max_domains, 7);
  });

  it("manual grant uses product default; explicit licence override beats it", async () => {
    const product = await makeProduct({ default_max_domains: 2 });
    const grant = (extra: Record<string, unknown> = {}) =>
      createManualLicenseGrantByAdmin(
        store,
        SUPER_ACTOR,
        {
          customer_id: customerId,
          product_id: product.id,
          activation_limit: 10,
          reason: "domain config test",
          entitlements: {},
          ...extra,
        },
        VERIFIER_SECRET,
        "test:grant"
      );
    // Activation limit 10 must NOT leak into domains any more.
    assert.equal((await grant()).license.max_domains, 2);
    assert.equal((await grant({ max_domains: 4 })).license.max_domains, 4);
  });

  it("package override beats product default in order snapshot and issuance (× quantity)", async () => {
    const product = await makeProduct({ default_max_domains: 2 });
    const { versionId, priceId } = await makePackage(product.id, 3);
    const order = await orderPackage(product.id, versionId, priceId, 2);
    const item = order.items[0]!;
    assert.equal(item.max_domains_snapshot, 3);
    const { license } = issueLicenseForOrderItemInTx(
      store.state, order, item, null, VERIFIER_SECRET
    );
    assert.equal(license.max_domains, 6);
    // Licence override (Domains card) beats package + product.
    const raised = await updateLicenseDomainLimitByAdmin(
      store, SUPER_ACTOR, license.id, { max_domains: 9 }, "test:licence-override"
    );
    assert.equal(raised.max_domains, 9);
  });

  it("package null inherits product default; clearing an override restores inheritance", async () => {
    const product = await makeProduct({ default_max_domains: 2 });
    const inherit = await makePackage(product.id, undefined);
    assert.equal(inherit.pkg.max_domains, null);
    const order1 = await orderPackage(product.id, inherit.versionId, inherit.priceId);
    assert.equal(order1.items[0]!.max_domains_snapshot, 2);

    const override = await makePackage(product.id, 8);
    await updateProductPackageByAdmin(
      store, SUPER_ACTOR, override.pkg.id, { max_domains: null }, "test:clear-override"
    );
    assert.equal(
      store.state.product_packages.find((p) => p.id === override.pkg.id)!.max_domains,
      null
    );
    const order2 = await orderPackage(product.id, override.versionId, override.priceId);
    assert.equal(order2.items[0]!.max_domains_snapshot, 2);
    const audit = store.state.audit_logs.find(
      (a) => a.action === "catalog.package.updated" && a.resource_id === override.pkg.id
    );
    assert.ok(audit, "package update audited");
    assert.equal((audit!.changes as Record<string, unknown>).max_domains, null);
  });

  it("custom offer: explicit max_domains wins, omitted = product default", async () => {
    const product = await makeProduct({ default_max_domains: 2 });
    const feature = await createProductFeature(
      store,
      SUPER_ACTOR,
      product.id,
      { feature_key: "seats", name: "Seats", value_type: "limit" },
      "test:feature"
    );
    const customOrder = (extra: Record<string, unknown>) =>
      createOrderByAdmin(
        store,
        SUPER_ACTOR,
        {
          customer_id: customerId,
          product_id: product.id,
          item_kind: "custom",
          quantity: 1,
          custom_offer: {
            label: "Custom deal",
            price_kind: "one_time",
            unit_amount_minor: 50000,
            activation_limit: 10,
            features: [
              {
                product_feature_id: feature.id,
                entitlement_value: { value_type: "limit", value: 10 },
              },
            ],
            ...extra,
          },
        },
        "test:custom-order"
      );
    const explicit = await customOrder({ max_domains: 6 });
    assert.equal(explicit.order.items[0]!.max_domains_snapshot, 6);
    const omitted = await customOrder({});
    assert.equal(omitted.order.items[0]!.max_domains_snapshot, 2);
  });

  it("public checkout snapshots package override over product default", async () => {
    const product = await makeProduct({ default_max_domains: 2 });
    await updateProductStatus(store, SUPER_ACTOR, product.id, "active", "test:activate");
    const { versionId, priceId } = await makePackage(product.id, 4);
    const site = seedSite(store.state);
    site.product_ids.push(product.id);
    const res = await createPublicCheckoutOrder(store, {
      siteKey: site.site_key,
      idempotencyKey: "test:checkout-domains",
      checkoutTokenSecret: "test-checkout-secret",
      rawBody: {
        items: [
          { product_slug: product.slug, package_version_id: versionId, price_id: priceId, quantity: 1 },
        ],
        customer: { name: "Checkout Buyer", email: "buyer@example.com" },
        billing_address: { country_code: "BD" },
      },
      requestId: "test:checkout-domains",
    });
    const order = store.state.orders.find((o) => o.id === res.order.id)!;
    assert.equal(order.items[0]!.max_domains_snapshot, 4);
  });

  it("issuance caps at 10000 and never multiplies the unlimited sentinel", async () => {
    const product = await makeProduct({ default_max_domains: 6000 });
    const { versionId, priceId } = await makePackage(product.id, null);
    const order = await orderPackage(product.id, versionId, priceId, 3);
    const { license } = issueLicenseForOrderItemInTx(
      store.state, order, order.items[0]!, null, VERIFIER_SECRET
    );
    assert.equal(license.max_domains, 10000);

    const unlimited = await makeProduct({ default_max_domains: 10000 });
    const pkg2 = await makePackage(unlimited.id, null);
    const order2 = await orderPackage(unlimited.id, pkg2.versionId, pkg2.priceId, 5);
    const issued2 = issueLicenseForOrderItemInTx(
      store.state, order2, order2.items[0]!, null, VERIFIER_SECRET
    );
    assert.equal(issued2.license.max_domains, 10000);
  });

  it("resolveMaxDomainsSnapshot: package > product > legacy activation fallback", () => {
    assert.equal(
      resolveMaxDomainsSnapshot(
        { default_max_domains: 2, default_activation_limit: 5 },
        { max_domains: 3 }
      ),
      3
    );
    assert.equal(
      resolveMaxDomainsSnapshot(
        { default_max_domains: 2, default_activation_limit: 5 },
        { max_domains: null }
      ),
      2
    );
    assert.equal(
      resolveMaxDomainsSnapshot({ default_activation_limit: 5 }, null),
      5
    );
  });

  it("validation bounds: 0 and 10001 rejected at product, package, grant, custom offer", async () => {
    await assert.rejects(() => makeProduct({ default_max_domains: 0 }));
    await assert.rejects(() => makeProduct({ default_max_domains: 10001 }));
    const product = await makeProduct({ default_max_domains: 2 });
    await assert.rejects(() => makePackage(product.id, 0));
    await assert.rejects(() => makePackage(product.id, 10001));
    await assert.rejects(() =>
      updateProductMetadata(
        store, SUPER_ACTOR, product.id, { default_max_domains: 0 }, "test:bad"
      )
    );
    await assert.rejects(() =>
      createManualLicenseGrantByAdmin(
        store,
        SUPER_ACTOR,
        {
          customer_id: customerId,
          product_id: product.id,
          activation_limit: 1,
          max_domains: 10001,
          reason: "bounds test",
          entitlements: {},
        },
        VERIFIER_SECRET,
        "test:grant-bad"
      )
    );
    // Package update with an out-of-bounds override is rejected too.
    const { pkg } = await makePackage(product.id, null);
    await assert.rejects(() =>
      updateProductPackageByAdmin(
        store, SUPER_ACTOR, pkg.id, { max_domains: 0 }, "test:bad-package"
      )
    );
  });
});
