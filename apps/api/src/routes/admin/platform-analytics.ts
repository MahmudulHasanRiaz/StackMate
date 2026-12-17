/**
 * Admin analytics routes (Hono) — Hono migration Phase 1.
 *
 * Split out of platform.ts (500-line cap). Dashboard overview +
 * profit & loss. Converted verbatim from app.ts (baseline
 * feat e382d65).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppEnv } from "../../types/context.ts";
import { AppError } from "../../shared/errors.ts";
import {
  assertStaffPermissionAudited,
  type StaffPrincipal,
} from "../../modules/identity/service.ts";
import {
  createSuccessEnvelope,
  formatDisplayDateDDMMYYYY,
  isoDateOnlyInTimeZone,
} from "../../../../../packages/contracts/src/index.ts";
import { computeVerifiedRevenueMinor, isRevenueOrder } from "../../modules/analytics/revenue.ts";
import {
  computeOrderPaid,
  computeOrderRemaining,
} from "../../modules/customers/service.ts";
import type { StackMateBindings } from "../../env.ts";
import type { DatabaseState } from "../../platform/db/store.ts";
import {
  isTimestampInOverviewRange,
  parseOverviewRange,
  type OverviewRange,
} from "../../modules/analytics/overview-range.ts";
import { computeProfitLoss } from "../../modules/analytics/pnl.ts";
import { computeDashboard } from "../../modules/analytics/dashboard.ts";

// --- HTTP plumbing copied from app.ts handleRequest (closures there) ---

function requirePrincipal(c: Context<AppEnv>): StaffPrincipal {
  const principal = c.var.principal;
  if (!principal) {
    throw new AppError(
      "UNAUTHORIZED",
      "Valid staff authentication session required.",
      401
    );
  }
  return principal;
}

function ok<T>(c: Context<AppEnv>, data: T, status = 200): Response {
  return c.json(createSuccessEnvelope(data, c.var.requestId), status as ContentfulStatusCode);
}

function sortByTimestamp<T extends { id: string }>(
  items: T[],
  field: string,
  direction: "desc" | "asc"
): T[] {
  const timeOf = (row: T): number => {
    const n = new Date(
      String((row as Record<string, unknown>)[field] ?? "")
    ).getTime();
    return Number.isFinite(n) ? n : 0;
  };
  return [...items].sort((a, b) => {
    const byTime = timeOf(a) - timeOf(b);
    if (byTime !== 0) return direction === "desc" ? -byTime : byTime;
    return a.id.localeCompare(b.id);
  });
}

// B-05: cursor pagination for the append-heavy lists (audit logs,
// tracking events, outbox). Offset paging over append-heavy tables
// can skip/duplicate rows between pages as rows are inserted; a
// cursor pins the position. Rows are newest-first
// (created_at DESC, id DESC tiebreak); the cursor is the last row
// of the previous page. A malformed ?cursor= is a 400, never a
// silent restart from page 1.

// E-09/E-11: renewal buckets over subscriptions (see
// admin-subscriptions.ts — same definitions, copied from app.ts).
const RENEWAL_UPCOMING_DAYS = 30;
const renewalDayOf = (
  iso: string | null | undefined,
  timeZone = "Asia/Dhaka"
): string | null => {
  if (typeof iso !== "string" || iso.length < 10) return null;
  try { return isoDateOnlyInTimeZone(iso, timeZone); } catch { return null; }
};
const addDaysIso = (day: string, days: number): string => {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const renewalBucketOf = (
  sub: { status: string; next_renewal_at: string | null },
  todayDay: string,
  timeZone = "Asia/Dhaka"
): "upcoming" | "due" | "overdue" | "failed" | "cancelled" | null => {
  if (sub.status === "cancelled") return "cancelled";
  if (sub.status === "past_due") return "failed";
  const day = renewalDayOf(sub.next_renewal_at, timeZone);
  if (day === null) return null;
  if (day < todayDay) return "overdue";
  if (day <= addDaysIso(todayDay, 7)) return "due";
  if (day <= addDaysIso(todayDay, RENEWAL_UPCOMING_DAYS)) return "upcoming";
  return null;
};

export function registerAdminPlatformAnalyticsRoutes(app: Hono<AppEnv>): void {
// Overview payload (totals + panels) computed from the already-loaded
// in-memory state. Shared by the overview endpoint and the
// dashboard-stream endpoint so the two can never drift apart.
function computeOverview(
  state: DatabaseState,
  env: StackMateBindings,
  canSeeRevenue: boolean,
  range: OverviewRange | null,
  gates: { customers: boolean; licenses: boolean } = { customers: true, licenses: true },
) {
  const timeZone = env.DEFAULT_TIMEZONE;
  const inRange = (iso: string | null | undefined) =>
    isTimestampInOverviewRange(iso, range, timeZone);
  // Revenue: paid orders completed in the range. A null range
  // (all time) matches every paid order, including one with no
  // completed_at — exactly the pre-filter computation.
  // B3/B4: one-currency revenue, refunds netted in refund period.
  const verifiedRevenueMinor = computeVerifiedRevenueMinor(state, {
    range, timeZone, currencyCode: env.DEFAULT_CURRENCY,
  });
  const ordersInRange = state.orders.filter((o) => inRange(o.created_at));
  const paidOrdersInRange = ordersInRange.filter((o) => isRevenueOrder(o) && o.currency_code === env.DEFAULT_CURRENCY);
  const pendingSubmissions = state.payment_submissions.filter(
    (s) => s.status === "submitted" || s.status === "under_review"
  );

  // B-06: one call instead of four — the overview carries the
  // three dashboard panels' top-5 rows (Worker D consumes
  // `panels`; the SPA's separate panel queries stay as a
  // fallback until it switches over). Panels are server-sorted
  // over the full set, so a row is never hidden by a
  // creation-sorted ?limit=100 window (the old D-02 gap).
  // E-11: upcoming_renewals = renewable subscriptions whose
  // next renewal falls within 30 days (the upcoming + due
  // buckets of the renewals view).
  const todayDay = isoDateOnlyInTimeZone(new Date().toISOString(), timeZone);
  const upcomingRenewals = state.subscriptions.filter((s) => {
    const bucket = renewalBucketOf(s, todayDay, timeZone);
    return bucket === "upcoming" || bucket === "due";
  });
  const customerById = new Map(state.customers.map((cu) => [cu.id, cu]));
  const expiringLicensesAll = !gates.licenses ? [] : state.licenses.filter((l) => {
    if (l.status !== "active") return false;
    const day = renewalDayOf(l.expires_at, timeZone);
    return day !== null && day >= todayDay && day <= addDaysIso(todayDay, RENEWAL_UPCOMING_DAYS);
  });
  const panels = {
    recent_orders: !canSeeRevenue ? [] : sortByTimestamp(state.orders, "created_at", "desc")
      .slice(0, 5)
      .map((o) => ({
        ...o,
        customer: gates.customers ? (customerById.get(o.customer_id) ?? null) : null,
        paid_amount_minor: computeOrderPaid(state, o.id),
        remaining_minor: computeOrderRemaining(state, o),
        created_date_display: formatDisplayDateDDMMYYYY(
          o.created_at,
          env.DEFAULT_TIMEZONE
        ),
      })),
    pending_submissions: !canSeeRevenue ? [] : [...pendingSubmissions]
      .sort((a, b) => (a.submitted_at < b.submitted_at ? 1 : -1))
      .slice(0, 5)
      .map((s) => ({
        ...s,
        customer: gates.customers ? (customerById.get(s.customer_id) ?? null) : null,
        order_number:
          state.orders.find((o) => o.id === s.order_id)?.order_number ?? null,
      })),
    expiring_licenses: [...expiringLicensesAll]
      .sort((a, b) => (a.expires_at ?? "") < (b.expires_at ?? "") ? -1 : 1)
      .slice(0, 5)
      .map((l) => {
        const { license_key_hash: _h, issued_raw_key_once: _r, license_key_ciphertext: _ct, ...safe } = l;
        const customer = customerById.get(l.customer_id);
        const product = state.products.find((p) => p.id === l.product_id);
        return {
          ...safe,
          customer_name: gates.customers ? (customer?.name ?? null) : null,
          product_code: product?.code ?? null,
          product_name: product?.name ?? null,
          active_activations_count: l.activations.filter((a) => a.status === "active")
            .length,
          expires_date_display: l.expires_at
            ? formatDisplayDateDDMMYYYY(l.expires_at, env.DEFAULT_TIMEZONE)
            : "Lifetime",
        };
      }),
  };

  return {
    currency_code: env.DEFAULT_CURRENCY,
    total_products: state.products.length,
    active_products: state.products.filter((p) => p.status === "active").length,
    total_customers: gates.customers ? state.customers.length : null,
    // F-02: order/payment counts are finance data too — gated
    // on the same canSeeRevenue predicate as
    // verified_revenue_minor (null, not 0, when the caller
    // lacks payments.read, so a missing value is never
    // mistaken for "no orders"). The SPA hides these cards on
    // null, as it does for revenue.
    total_orders: canSeeRevenue ? ordersInRange.length : null,
    paid_orders: canSeeRevenue ? paidOrdersInRange.length : null,
    pending_payment_submissions: canSeeRevenue ? pendingSubmissions.length : null,
    upcoming_renewals: upcomingRenewals.length,
    panels,
    // Honest panel totals: panels slice top 5; totals are full counts.
    panel_totals: {
      recent_orders: canSeeRevenue ? state.orders.length : null,
      pending_submissions: canSeeRevenue ? pendingSubmissions.length : null,
      expiring_licenses: gates.licenses ? expiringLicensesAll.length : null,
    },
    load_truncation: state.load_truncation ?? null,
    active_subscriptions: state.subscriptions.filter((s) => s.status === "active")
      .length,
    active_licenses: gates.licenses ? state.licenses.filter((l) => l.status === "active").length : null,
    expired_or_revoked_licenses: !gates.licenses ? null : state.licenses.filter(
      (l) => l.status === "expired" || l.status === "revoked"
    ).length,
    verified_revenue_minor: canSeeRevenue ? verifiedRevenueMinor : null,
    pending_outbox_events: state.outbox_events.filter(
      (e) => e.status === "pending"
    ).length,
    range,
  };
}

  app.get("/api/v1/admin/analytics/overview", async (c) => {
    const store = c.var.store;
    const env = c.var.env;
    const principal = requirePrincipal(c);
    const requestId = c.var.requestId;
    await assertStaffPermissionAudited(store, principal, "products.read", requestId);
    // M-8: revenue is finance data — only callers who can see
    // payments see it. There is no finance.* permission in the
    // seed catalogue (only the finance_manager ROLE, which holds
    // payments.read), so payments.read is the gate; null (not 0)
    // when the caller lacks it, so a missing value is never
    // mistaken for "no revenue". The SPA hides the revenue card
    // on null.
    const canSeeRevenue =
      principal.roles.includes("super_admin") ||
      principal.permissions.includes("payments.read");
    const range = parseOverviewRange(new URL(c.req.url).searchParams);
    return ok(c, computeOverview(store.state, env, canSeeRevenue, range, {
      customers: principal.roles.includes("super_admin") || principal.permissions.includes("customers.read"),
      licenses: principal.roles.includes("super_admin") || principal.permissions.includes("licenses.read"),
    }));
  });

  // OD-07 dashboard (PRD §18) — full dashboard surface in one call:
  // totals, revenue series (daily ≤ 92 days, else weekly from Monday),
  // payment-method distribution, upcoming renewals (top 10), plus
  // filter options. Pure computation over the already-loaded
  // store.state (see modules/analytics/dashboard.ts header): this
  // endpoint adds ZERO additional DB queries. Filters combine with
  // AND; invalid enum values and unknown productId are 400
  // VALIDATION_ERROR (thrown by computeDashboard). Permission gating
  // follows the overview precedent (products.read to call;
  // payments.read / super_admin for money fields, null when gated).
  app.get("/api/v1/admin/analytics/dashboard", async (c) => {
    const store = c.var.store;
    const env = c.var.env;
    const principal = requirePrincipal(c);
    const requestId = c.var.requestId;
    await assertStaffPermissionAudited(store, principal, "products.read", requestId);
    const canSeeMoney =
      principal.roles.includes("super_admin") ||
      principal.permissions.includes("payments.read");
    const params = new URL(c.req.url).searchParams;
    const range = parseOverviewRange(params);
    // Empty-string query values count as absent, not as a filter.
    const queryOrNull = (name: string): string | null => {
      const value = c.req.query(name);
      return value ? value : null;
    };
    const result = computeDashboard(store.state, {
      range,
      productId: queryOrNull("productId"),
      paymentStatus: queryOrNull("paymentStatus"),
      subscriptionStatus: queryOrNull("subscriptionStatus"),
      source: queryOrNull("source"),
      currencyCode: env.DEFAULT_CURRENCY,
      timeZone: env.DEFAULT_TIMEZONE,
      todayDay: isoDateOnlyInTimeZone(new Date().toISOString(), env.DEFAULT_TIMEZONE),
      canSeeMoney,
    });
    return ok(c, result);
  });

  // Dashboard stream (streaming + skeleton round, 2026-12-08) — ONE
  // request that pays the store load once and streams the dashboard
  // in three NDJSON events: totals → series → panels.
  //
  // The store is opened once by the requestStore middleware before
  // the handler runs and closed in its `finally` after the handler
  // returns (middleware/store.ts) — so the handler precomputes all
  // three sections from the already-loaded in-memory state BEFORE
  // returning, and the ReadableStream only enqueues those precomputed
  // lines. No DB access happens during stream pull, so the close is
  // safe. No `{data}` envelope and no Content-Length: the SPA reads
  // NDJSON lines as they arrive and falls back to the overview +
  // dashboard endpoints on any stream error.
  app.get("/api/v1/admin/analytics/dashboard-stream", async (c) => {
    const store = c.var.store;
    const env = c.var.env;
    const principal = requirePrincipal(c);
    const requestId = c.var.requestId;
    await assertStaffPermissionAudited(store, principal, "products.read", requestId);
    const canSeeMoney =
      principal.roles.includes("super_admin") ||
      principal.permissions.includes("payments.read");
    const params = new URL(c.req.url).searchParams;
    const range = parseOverviewRange(params);
    const queryOrNull = (name: string): string | null => {
      const value = c.req.query(name);
      return value ? value : null;
    };
    // Validate + compute BEFORE emitting anything: a bad filter is a
    // normal 400 JSON error, never a half-emitted stream.
    const overview = computeOverview(store.state, env, canSeeMoney, range, {
      customers: principal.roles.includes("super_admin") || principal.permissions.includes("customers.read"),
      licenses: principal.roles.includes("super_admin") || principal.permissions.includes("licenses.read"),
    });
    const dashboard = computeDashboard(store.state, {
      range,
      productId: queryOrNull("productId"),
      paymentStatus: queryOrNull("paymentStatus"),
      subscriptionStatus: queryOrNull("subscriptionStatus"),
      source: queryOrNull("source"),
      currencyCode: env.DEFAULT_CURRENCY,
      timeZone: env.DEFAULT_TIMEZONE,
      todayDay: isoDateOnlyInTimeZone(new Date().toISOString(), env.DEFAULT_TIMEZONE),
      canSeeMoney,
    });
    const { panels, ...totals } = overview;
    const lines = [
      JSON.stringify({ event: "totals", data: totals }),
      JSON.stringify({ event: "series", data: dashboard }),
      JSON.stringify({ event: "panels", data: panels }),
    ];
    let index = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (index < lines.length) {
          controller.enqueue(new TextEncoder().encode(`${lines[index]!}\n`));
          index += 1;
        } else {
          controller.close();
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
        "X-Request-Id": requestId,
      },
    });
  });

  // Profit & Loss — sales are the dashboard verified-revenue
  // definition (paid + completed in range, order totals) minus
  // succeeded refunds recorded in range; see pnl.ts header.


  app.get("/api/v1/admin/analytics/profit-loss", async (c) => {
    const store = c.var.store;
    const env = c.var.env;
    const principal = requirePrincipal(c);
    const requestId = c.var.requestId;
    await assertStaffPermissionAudited(store, principal, "expenses.read", requestId);
    const range = parseOverviewRange(new URL(c.req.url).searchParams);
    const productId = c.req.query("productId") ?? null;
    const result = computeProfitLoss(store.state, {
      range,
      productId,
      timeZone: env.DEFAULT_TIMEZONE,
    });
    return ok(c, result);
  });

}
