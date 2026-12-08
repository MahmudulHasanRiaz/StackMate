/**
 * Money/calculations audit fix round (B1–B10) — in-memory unit tests.
 * Rules: integer minor units; setup fee once per line; renewal is
 * recurring-only; credit is same-currency; revenue is net of refunds
 * in the refund period; Dhaka calendar boundaries; anchor day restored.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import {
  seedCustomer,
  seedOrder,
  seedPaymentMethod,
  seedProduct,
  seedSubscription,
  SUPER_ACTOR,
} from "./customer-order-helpers.ts";
import {
  approvePaymentSubmissionByStaff,
  createInstallmentsForOrderInTx,
  recordManualRefundByAdmin,
} from "../src/modules/payments/service.ts";
import {
  computeCustomerFinancials,
  computeOrderPaid,
  computeOrderRemaining,
} from "../src/modules/customers/service.ts";
import { createOrderByAdmin, generateInvoiceForOrderInTx } from "../src/modules/commerce/service.ts";
import { generateRenewalInvoiceInTx } from "../src/modules/subscriptions/service.ts";
import { computeDashboard } from "../src/modules/analytics/dashboard.ts";
import { computeProfitLoss } from "../src/modules/analytics/pnl.ts";
import { planSweepInTx } from "../src/modules/renewal/sweep.ts";
import { issueLicenseForOrderItemInTx } from "../src/modules/licensing/service.ts";
import { typeDefs } from "../src/graphql/schema.ts";
// @ts-expect-error new export in this round
import { addBillingIntervalInTimeZone, minorToMajorNumber } from "../../../packages/contracts/src/index.ts";

const APPROVE = { licenseVerifierSecret: "test-secret", requestId: "test:money" };
type AnyRec = Record<string, any>;

function seedSubmission(store: StackMateDataStore, orderId: string, customerId: string, methodId: string, amount: number, currency = "BDT") {
  const sub: AnyRec = {
    id: randomUUID(), order_id: orderId, customer_id: customerId, payment_method_id: methodId,
    installment_id: null, amount_minor: amount, currency_code: currency, sender_name: null,
    sender_phone: null, sender_bank_name: null, sender_account_reference: null,
    transfer_rail_key: null, transaction_reference: `REF-${randomUUID().slice(0, 8)}`,
    normalized_transaction_reference: null, payment_date: null, proof_asset_id: null,
    duplicate_risk_Warning: false, status: "submitted", customer_note: null,
    submitted_at: new Date().toISOString(), reviewed_at: null, reviewed_by_user_id: null,
  };
  store.state.payment_submissions.push(sub as never);
  return sub.id as string;
}

function seedCatalog(store: StackMateDataStore, opts: { amount?: number; setup?: number; currency?: string; featureValue?: number } = {}) {
  const s = store.state;
  const product = seedProduct(s, { default_activation_limit: 1 });
  const pkgId = randomUUID(); const versionId = randomUUID(); const priceId = randomUUID();
  s.product_packages.push({ id: pkgId, product_id: product.id, package_key: "starter", name: "Starter", description: null, status: "active", current_version_id: versionId, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  s.package_versions.push({
    id: versionId, package_id: pkgId, product_id: product.id, version_number: 1, status: "published",
    change_summary: null, published_at: new Date().toISOString(), created_at: new Date().toISOString(),
    features: opts.featureValue === undefined ? [] : [{
      id: randomUUID(), package_version_id: versionId, product_id: product.id, product_feature_id: randomUUID(),
      feature_key_snapshot: "max_websites", value_type_snapshot: "limit" as const,
      entitlement_value: { value_type: "limit", value: opts.featureValue }, unit_snapshot: null,
    }],
  });
  s.package_prices.push({
    id: priceId, package_version_id: versionId, price_key: "monthly", price_kind: "recurring",
    amount_minor: opts.amount ?? 10000, currency_code: opts.currency ?? "BDT", interval_unit: "month",
    interval_count: 1, trial_days: 0, setup_fee_minor: opts.setup ?? 5000, status: "active",
    used_in_orders: false, created_at: new Date().toISOString(),
  });
  return { product, versionId, priceId };
}

describe("money audit B1/B3 — credit on installment-less orders, per currency", () => {
  it("applied credit counts as paid; partial refund nets only the refunded portion", async () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state, { credit_balance_minor: 20000 });
    const method = seedPaymentMethod(store.state);
    const order = seedOrder(store.state, customer.id, product, { total_minor: 50000, subtotal_minor: 50000 });
    // No installments (checkout/renewal shape).
    const subId = seedSubmission(store.state ? store : store, order.id, customer.id, method.id, 30000);
    const approved = await approvePaymentSubmissionByStaff(store, SUPER_ACTOR, subId,
      { verified_amount_minor: 30000, currency_code: "BDT", verification_reference: "TXN-CREDIT-1", apply_credit_minor: 20000 }, APPROVE);
    assert.equal(approved.payment_status, "paid");
    assert.equal(computeOrderPaid(store.state, order.id), 50000);
    assert.equal(computeOrderRemaining(store.state, order), 0);
    const completedAt = store.state.orders.find((o) => o.id === order.id)!.completed_at;
    assert.ok(completedAt);

    const refund = await recordManualRefundByAdmin(store, SUPER_ACTOR,
      { order_id: order.id, amount_minor: 10000, currency_code: "BDT", reason: "partial" }, "test:refund");
    assert.equal(refund.transaction.status, "partially_refunded");
    // Entire txn must NOT drop out: 50000 settled − 10000 refunded.
    assert.equal(computeOrderPaid(store.state, order.id), 40000);
    assert.equal(refund.order.payment_status, "partially_paid");

    // Re-pay the remainder: completed_at (revenue period) must not move.
    const sub2 = seedSubmission(store, order.id, customer.id, method.id, 10000);
    await approvePaymentSubmissionByStaff(store, SUPER_ACTOR, sub2,
      { verified_amount_minor: 10000, currency_code: "BDT", verification_reference: "TXN-CREDIT-2" }, APPROVE);
    assert.equal(computeOrderPaid(store.state, order.id), 50000);
    assert.equal(store.state.orders.find((o) => o.id === order.id)!.completed_at, completedAt);
  });

  it("USD excess mints USD credit only; it cannot settle a BDT order", async () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    const method = seedPaymentMethod(store.state);
    const usd = seedOrder(store.state, customer.id, product, { total_minor: 10000, subtotal_minor: 10000, currency_code: "USD" });
    usd.items[0]!.currency_code = "USD";
    const s1 = seedSubmission(store, usd.id, customer.id, method.id, 15000, "USD");
    await approvePaymentSubmissionByStaff(store, SUPER_ACTOR, s1,
      { verified_amount_minor: 15000, currency_code: "USD", verification_reference: "TXN-USD-1" }, APPROVE);
    const cust = store.state.customers.find((c) => c.id === customer.id)! as AnyRec;
    assert.equal(cust.credit_balances?.USD, 5000);
    assert.equal(cust.credit_balance_minor, 0); // legacy column = BDT mirror only

    const bdt = seedOrder(store.state, customer.id, product, { total_minor: 5000, subtotal_minor: 5000 });
    const s2 = seedSubmission(store, bdt.id, customer.id, method.id, 1, "BDT");
    await assert.rejects(() => approvePaymentSubmissionByStaff(store, SUPER_ACTOR, s2,
      { verified_amount_minor: 1, currency_code: "BDT", verification_reference: "TXN-BDT-1", apply_credit_minor: 4999 }, APPROVE));

    const fin = computeCustomerFinancials(store.state, customer.id) as AnyRec;
    assert.equal(fin.currency_code, "BDT");
    assert.equal(fin.total_billed_minor, 5000); // BDT only, labelled
    assert.equal(fin.by_currency.USD.total_billed_minor, 10000);
    assert.equal(fin.by_currency.USD.credit_balance_minor, 5000);
    assert.equal(fin.by_currency.BDT.credit_balance_minor, 0);
  });
});

describe("money audit B2/B5 — setup once, renewal recurring-only, qty buys limit", () => {
  it("admin order: setup fee once per line, not per quantity; feature limit × qty", async () => {
    const store = new StackMateDataStore();
    const { product, versionId, priceId } = seedCatalog(store, { amount: 10000, setup: 5000, featureValue: 2 });
    const customer = seedCustomer(store.state);
    const { order, invoice } = await createOrderByAdmin(store, SUPER_ACTOR, {
      customer_id: customer.id, product_id: product.id, item_kind: "package",
      package_version_id: versionId, package_price_id: priceId, quantity: 3,
      discount_minor: 1000, tax_minor: 500,
    }, "test:order-setup");
    const item = order.items[0]! as AnyRec;
    assert.equal(item.unit_amount_minor, 10000);
    assert.equal(item.setup_fee_minor, 5000);
    assert.equal(item.line_subtotal_minor, 35000); // 3×10000 + 5000 once
    assert.equal(order.total_minor, 34500);
    assert.equal(item.activation_limit_snapshot, 2); // per-unit feature limit (license = 2 × qty 3), not default 1
    // B10 invoice footing + tax written per line.
    assert.equal(invoice.items.reduce((s, i) => s + i.line_amount_minor, 0), invoice.total_minor);
    assert.equal((invoice.items[0] as AnyRec).tax_amount_minor, 500);
  });

  it("renewal excludes setup, one-off discount and tax; legacy blended unit unblends via price", () => {
    const store = new StackMateDataStore();
    const { product, priceId } = seedCatalog(store, { amount: 10000, setup: 5000 });
    const customer = seedCustomer(store.state);
    const order = seedOrder(store.state, customer.id, product, { total_minor: 24500, subtotal_minor: 25000, discount_minor: 1000, tax_minor: 500 });
    const item = order.items[0]! as AnyRec;
    Object.assign(item, {
      package_price_id: priceId, price_kind_snapshot: "recurring", interval_unit_snapshot: "month",
      interval_count_snapshot: 1, quantity: 2, unit_amount_minor: 10000, setup_fee_minor: 5000,
      line_subtotal_minor: 25000, line_discount_minor: 1000, line_tax_minor: 500, line_total_minor: 24500,
    });
    const sub = seedSubscription(store.state, {
      customer_id: customer.id, product_id: product.id, source_order_item_id: item.id,
      unit_amount_minor: 10000, current_period_start: "2026-01-31T10:00:00.000Z",
      current_period_end: "2026-02-28T10:00:00.000Z", next_renewal_at: "2026-02-28T10:00:00.000Z",
      periods: [{ id: randomUUID(), subscription_id: "", period_number: 1, period_start: "2026-01-31T10:00:00.000Z", period_end: "2026-02-28T10:00:00.000Z", status: "active", renewal_order_id: order.id, invoice_id: null, payment_transaction_id: null, activated_at: null, created_at: "2026-01-31T10:00:00.000Z" }],
    });
    sub.periods[0]!.subscription_id = sub.id;
    const { renewal_order, renewal_invoice } = generateRenewalInvoiceInTx(store.state, sub, null, "test:renewal");
    assert.equal(renewal_order.total_minor, 20000); // 2 × recurring unit only
    assert.equal(renewal_order.discount_minor, 0);
    assert.equal(renewal_order.tax_minor, 0);
    assert.equal((renewal_order.items[0] as AnyRec).setup_fee_minor, 0);
    assert.equal(renewal_invoice.total_minor, 20000);
    // B7 anchor restoration: Jan 31 → Feb 28 → Mar 31 (not Mar 28).
    assert.equal(sub.periods[1]!.period_end.slice(0, 10), "2026-03-31");

    // Legacy: blended unit 15000 (10000+5000), no setup snapshot → unblend via price row.
    const store2 = new StackMateDataStore();
    const cat2 = seedCatalog(store2, { amount: 10000, setup: 5000 });
    const cust2 = seedCustomer(store2.state);
    const order2 = seedOrder(store2.state, cust2.id, cat2.product, { total_minor: 30000, subtotal_minor: 30000 });
    const item2 = order2.items[0]! as AnyRec;
    Object.assign(item2, { package_price_id: cat2.priceId, quantity: 2, unit_amount_minor: 15000, line_subtotal_minor: 30000, line_total_minor: 30000 });
    delete item2.setup_fee_minor;
    const sub2 = seedSubscription(store2.state, { customer_id: cust2.id, product_id: cat2.product.id, source_order_item_id: item2.id, unit_amount_minor: 15000 });
    const legacy = generateRenewalInvoiceInTx(store2.state, sub2, null, "test:renewal-legacy");
    assert.equal(legacy.renewal_order.total_minor, 20000);
  });

  it("license activation limit multiplies by quantity", () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    const order = seedOrder(store.state, customer.id, product);
    const item = order.items[0]!;
    item.activation_limit_snapshot = 2; item.quantity = 3;
    const { license } = issueLicenseForOrderItemInTx(store.state, order, item, null, "test-secret");
    assert.equal(license.activation_limit, 6);
  });

  it("dashboard renewal amount is the actual pending invoice total, else unit × qty", () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    const order = seedOrder(store.state, customer.id, product, { total_minor: 25000, subtotal_minor: 25000 });
    order.items[0]!.quantity = 3;
    const sub = seedSubscription(store.state, {
      customer_id: customer.id, product_id: product.id, source_order_item_id: order.items[0]!.id,
      unit_amount_minor: 10000, next_renewal_at: "2026-12-05T10:00:00.000Z",
      current_period_end: "2026-12-05T10:00:00.000Z",
    });
    const dash = () => computeDashboard(store.state, { range: null, currencyCode: "BDT", timeZone: "Asia/Dhaka", todayDay: "2026-12-01", canSeeMoney: true });
    assert.equal(dash().upcoming_renewals_list[0]?.amount_minor, 30000);
    sub.periods.push({ id: randomUUID(), subscription_id: sub.id, period_number: 2, period_start: "2026-12-05T10:00:00.000Z", period_end: "2027-01-05T10:00:00.000Z", status: "pending", renewal_order_id: order.id, invoice_id: null, payment_transaction_id: null, activated_at: null, created_at: "2026-12-01T10:00:00.000Z" });
    assert.equal(dash().upcoming_renewals_list[0]?.amount_minor, 25000);
  });
});

describe("money audit B3/B4/B9 — revenue net of refunds, per currency, shares reconcile", () => {
  function fixture() {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    const bdt = seedOrder(store.state, customer.id, product, {
      payment_status: "partially_paid", status: "completed", total_minor: 100000, subtotal_minor: 100000,
      created_at: "2026-01-10T10:00:00.000Z", completed_at: "2026-01-10T10:00:00.000Z",
    });
    const usd = seedOrder(store.state, customer.id, product, {
      payment_status: "paid", status: "completed", currency_code: "USD", total_minor: 99900, subtotal_minor: 99900,
      created_at: "2026-01-10T10:00:00.000Z", completed_at: "2026-01-10T10:00:00.000Z",
    });
    usd.items[0]!.currency_code = "USD";
    const txnId = randomUUID();
    store.state.payment_transactions.push({
      id: txnId, order_id: bdt.id, payment_method_id: null, payment_submission_id: null,
      provider_id: randomUUID(), provider_transaction_id: null, amount_minor: 100000,
      currency_code: "BDT", status: "partially_refunded", paid_at: "2026-01-10T10:00:00.000Z",
      verified_by_user_id: null, verification_source: "manual_staff", created_at: "2026-01-10T10:00:00.000Z",
    } as never);
    store.state.payment_refunds.push({
      id: randomUUID(), payment_transaction_id: txnId, amount_minor: 20000, currency_code: "BDT",
      status: "succeeded", reason: "partial", provider_refund_id: null, requested_by_user_id: null,
      processed_by_user_id: null, created_at: "2026-02-05T10:00:00.000Z", updated_at: "2026-02-05T10:00:00.000Z",
      from_order_minor: 20000, from_credit_minor: 0,
    } as never);
    return { store, product, customer, bdt };
  }
  const dash = (store: StackMateDataStore, range: { from: string; to: string } | null) =>
    computeDashboard(store.state, { range, currencyCode: "BDT", timeZone: "Asia/Dhaka", todayDay: "2026-02-10", canSeeMoney: true });

  it("dashboard: partial refund nets in refund period; USD never summed into BDT", () => {
    const { store } = fixture();
    assert.equal(dash(store, { from: "2026-01-01", to: "2026-01-31" }).totals.verified_revenue_minor, 100000);
    const feb = dash(store, { from: "2026-02-01", to: "2026-02-28" });
    assert.equal(feb.totals.verified_revenue_minor, -20000);
    assert.equal(feb.revenue_series.find((p) => p.day === "2026-02-05")?.revenue_minor, -20000);
    assert.equal(dash(store, null).totals.verified_revenue_minor, 80000);
  });

  it("P&L: cross-period refund nets in refund period even when order completed earlier", () => {
    const { store } = fixture();
    const jan = computeProfitLoss(store.state, { range: { from: "2026-01-01", to: "2026-01-31" }, timeZone: "Asia/Dhaka" });
    assert.equal(jan.sales.totalMinor, 100000);
    const feb = computeProfitLoss(store.state, { range: { from: "2026-02-01", to: "2026-02-28" }, timeZone: "Asia/Dhaka" });
    assert.equal(feb.sales.totalMinor, -20000);
    assert.equal(feb.trend.find((d) => d.date === "2026-02-05")?.salesMinor, -20000);
    const all = computeProfitLoss(store.state, { range: null, timeZone: "Asia/Dhaka" });
    assert.equal(all.sales.totalMinor, 80000);
  });

  it("P&L product shares reconcile (largest remainder) and fully-discounted lines don't double-count", () => {
    const store = new StackMateDataStore();
    const a = seedProduct(store.state, { name: "A" });
    const b = seedProduct(store.state, { name: "B" });
    const customer = seedCustomer(store.state);
    const order = seedOrder(store.state, customer.id, a, {
      payment_status: "paid", status: "completed", total_minor: 100, subtotal_minor: 3,
      completed_at: "2026-01-10T10:00:00.000Z", created_at: "2026-01-10T10:00:00.000Z",
    });
    order.items[0]!.line_total_minor = 1;
    const itemB = structuredClone(order.items[0]!);
    itemB.id = randomUUID(); itemB.product_id = b.id; itemB.line_total_minor = 2;
    itemB.entitlement_snapshot = { ...itemB.entitlement_snapshot, id: randomUUID(), order_item_id: itemB.id };
    order.items.push(itemB);
    // Fully discounted second order: line totals 0 but order total 5000 (tax).
    const order2 = seedOrder(store.state, customer.id, a, {
      payment_status: "paid", status: "completed", total_minor: 5000, subtotal_minor: 0, tax_minor: 5000,
      completed_at: "2026-01-11T10:00:00.000Z", created_at: "2026-01-11T10:00:00.000Z",
    });
    order2.items[0]!.line_total_minor = 0;
    const item2B = structuredClone(order2.items[0]!);
    item2B.id = randomUUID(); item2B.product_id = b.id;
    item2B.entitlement_snapshot = { ...item2B.entitlement_snapshot, id: randomUUID(), order_item_id: item2B.id };
    order2.items.push(item2B);
    const pnl = computeProfitLoss(store.state, { range: null, timeZone: "Asia/Dhaka" });
    assert.equal(pnl.sales.totalMinor, 5100);
    assert.equal(pnl.byProduct.reduce((s, p) => s + p.salesMinor, 0), 5100);
  });
});

describe("money audit B7/B10 — Dhaka boundaries, guards, exponent-aware, GraphQL scalar", () => {
  it("sweep uses Dhaka day for period end, not the UTC slice", () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    // Period ends 2026-02-01 01:30 Dhaka (= Jan 31 19:30Z); now Feb 1 00:30 Dhaka.
    const sub = seedSubscription(store.state, {
      customer_id: customer.id, product_id: product.id,
      current_period_end: "2026-01-31T19:30:00.000Z", next_renewal_at: "2026-01-31T19:30:00.000Z",
    });
    planSweepInTx(store.state, new Date("2026-01-31T18:30:00.000Z"), "test-secret", "test:sweep", "Asia/Dhaka");
    assert.equal(sub.status, "active"); // not past_due: Dhaka period-end day is today
  });

  it("billing interval in Dhaka time restores anchor day", () => {
    // Jan 31 02:00 Dhaka = Jan 30 20:00Z. +1 month → Feb 28 Dhaka; anchor 31 → Mar 31 Dhaka.
    const feb = addBillingIntervalInTimeZone("2026-01-30T20:00:00.000Z", "month", 1, "Asia/Dhaka", 31);
    assert.equal(feb, "2026-02-27T20:00:00.000Z");
    const mar = addBillingIntervalInTimeZone(feb, "month", 1, "Asia/Dhaka", 31);
    assert.equal(mar, "2026-03-30T20:00:00.000Z");
  });

  it("zero/invalid installment plans are rejected, never zero rows", () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    const order = seedOrder(store.state, customer.id, product);
    assert.throws(() => createInstallmentsForOrderInTx(store.state, order,
      { kind: "equal_installments", installment_count: 0, interval_days: 30 }, new Date()));
    assert.throws(() => createInstallmentsForOrderInTx(store.state, order,
      { kind: "equal_installments", installment_count: 2.5, interval_days: 30 }, new Date()));
    assert.throws(() => createInstallmentsForOrderInTx(store.state, order,
      { kind: "equal_installments", installment_count: 3, interval_days: 0 }, new Date()));
    assert.equal(store.state.order_installments.length, 0);
  });

  it("minor→major is exponent-aware (JPY 0, BDT 2)", () => {
    assert.equal(minorToMajorNumber(500, "JPY"), 500);
    assert.equal(minorToMajorNumber(150050, "BDT"), 1500.5);
  });

  it("GraphQL money fields are not 32-bit Int", () => {
    assert.ok(!/_minor: Int/.test(typeDefs), "money minor fields must use a safe scalar");
  });

  it("invoice generation foots: line amounts sum to total, tax per line", () => {
    const store = new StackMateDataStore();
    const product = seedProduct(store.state);
    const customer = seedCustomer(store.state);
    const order = seedOrder(store.state, customer.id, product, { total_minor: 34500, subtotal_minor: 35000, discount_minor: 1000, tax_minor: 500 });
    Object.assign(order.items[0]!, { quantity: 3, unit_amount_minor: 10000, line_subtotal_minor: 35000, line_discount_minor: 1000, line_tax_minor: 500, line_total_minor: 34500 });
    const invoice = generateInvoiceForOrderInTx(store.state, order, "initial");
    assert.equal(invoice.items.reduce((s, i) => s + i.line_amount_minor, 0), invoice.total_minor);
    assert.equal((invoice.items[0] as AnyRec).tax_amount_minor, 500);
  });
});
