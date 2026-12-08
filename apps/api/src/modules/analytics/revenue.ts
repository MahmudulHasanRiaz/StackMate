/**
 * Verified revenue — ONE definition for dashboard, overview, GraphQL
 * KPIs and P&L (money audit B3/B4).
 *
 * Gross: order totals for orders that reached verified-paid
 * (completed_at set — a later refund never clears it, so a partial
 * refund no longer removes the whole total), completed inside the
 * range on the Dhaka calendar. A legacy paid order with no
 * completed_at counts only in the all-time (null) range.
 * Net: succeeded refunds subtract their from_order portion in the
 * period the refund was recorded (Dhaka day), even when the order
 * completed in an earlier period. The from_credit portion was never
 * revenue (unspent overpayment) and is not subtracted.
 * Currency: exactly one currency per computation (default BDT,
 * labelled by callers). Minor units of other currencies are never
 * summed in.
 */
import type { DatabaseState, OrderRecord } from "../../platform/db/store.ts";
import {
  isTimestampInOverviewRange,
  type OverviewRange,
} from "./overview-range.ts";

export interface RevenueScope {
  range: OverviewRange | null;
  timeZone: string;
  currencyCode?: string;
  /** Pre-filtered orders (e.g. dashboard product/source filters). */
  orders?: readonly OrderRecord[];
}

export function isRevenueOrder(order: OrderRecord): boolean {
  if (order.status === "cancelled") return false;
  return order.completed_at !== null || order.payment_status === "paid";
}

export function grossRevenueOrders(
  state: DatabaseState,
  scope: RevenueScope,
): OrderRecord[] {
  const currency = (scope.currencyCode ?? "BDT").toUpperCase();
  return (scope.orders ?? state.orders).filter(
    (o) =>
      o.currency_code.toUpperCase() === currency &&
      isRevenueOrder(o) &&
      // Bounded range requires a completed day inside it; null range
      // also matches the legacy paid-without-completed_at order.
      (scope.range === null
        ? true
        : o.completed_at !== null &&
          isTimestampInOverviewRange(o.completed_at, scope.range, scope.timeZone)),
  );
}

export interface RefundRevenueEntry {
  order: OrderRecord;
  amountMinor: number;
  createdAt: string;
}

export function refundRevenueEntries(
  state: DatabaseState,
  scope: RevenueScope,
): RefundRevenueEntry[] {
  const currency = (scope.currencyCode ?? "BDT").toUpperCase();
  const allowedOrderIds = scope.orders
    ? new Set(scope.orders.map((o) => o.id))
    : null;
  const txnById = new Map(state.payment_transactions.map((t) => [t.id, t]));
  const orderById = new Map(state.orders.map((o) => [o.id, o]));
  const entries: RefundRevenueEntry[] = [];
  for (const refund of state.payment_refunds ?? []) {
    if (refund.status !== "succeeded") continue;
    if (refund.currency_code.toUpperCase() !== currency) continue;
    if (!isTimestampInOverviewRange(refund.created_at, scope.range, scope.timeZone)) {
      continue;
    }
    const txn = txnById.get(refund.payment_transaction_id);
    if (!txn) continue;
    const order = orderById.get(txn.order_id);
    if (!order || !isRevenueOrder(order)) continue;
    if (order.currency_code.toUpperCase() !== currency) continue;
    if (allowedOrderIds && !allowedOrderIds.has(order.id)) continue;
    const amountMinor = refund.from_order_minor ?? refund.amount_minor;
    if (amountMinor <= 0) continue;
    entries.push({ order, amountMinor, createdAt: refund.created_at });
  }
  return entries;
}

export function computeVerifiedRevenueMinor(
  state: DatabaseState,
  scope: RevenueScope,
): number {
  const gross = grossRevenueOrders(state, scope).reduce(
    (sum, o) => sum + o.total_minor,
    0,
  );
  const refunds = refundRevenueEntries(state, scope).reduce(
    (sum, e) => sum + e.amountMinor,
    0,
  );
  return gross - refunds;
}
