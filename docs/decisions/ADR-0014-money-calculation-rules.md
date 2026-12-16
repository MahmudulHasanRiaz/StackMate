# ADR-0014: Money Calculation Rules (Audit Fix Round A)

- Status: accepted
- Date: 2026-12-08

## Context

The final pre-production audit (findings B1–B10) found money math that
lost customer credit, charged setup fees per quantity and on every
renewal, mixed currencies, and netted refunds in the wrong period.
This ADR records the calculation rules the code now enforces.

## Decision — the rules

1. **Integer minor units everywhere.** All amounts are integer minor
   units (poisha/cents). Major→minor conversion only through contracts
   `parseMajorStringToMinor` (string/BigInt, currency-exponent aware);
   never float `Math.round(Number * 100)`. GraphQL exposes minor units
   as the safe-integer `MinorUnits` scalar, not 32-bit `Int`.
2. **Setup fee once per order line.** Line subtotal =
   `unit_amount × quantity + setup_fee` (setup is NOT multiplied by
   quantity). `order_items.setup_fee_minor` snapshots it; the unit
   amount is the recurring amount only.
3. **Renewal is recurring-only.** A renewal order charges
   `recurring unit × quantity` — no setup fee, and one-off discount/tax
   from the original order are not cloned.
4. **Credit is per currency.** `customers.credit_balances` (jsonb map)
   holds one balance per currency. Credit can only be applied to an
   order in the same currency; overpayment mints credit only in the
   order's currency. The legacy `credit_balance_minor` column is the
   BDT mirror of the map (pre-existing balances are BDT).
5. **Paid includes applied credit, net of refunds.** An order's paid
   amount counts money applied to the order plus credit applied to it
   (`payment_transactions.applied_to_order_minor` /
   `credit_applied_minor`), minus the from-order portion of refunds
   (`payment_refunds.from_order_minor`). A partial refund never drops
   the whole transaction from paid. `completed_at` is set once and
   never overwritten.
6. **Revenue is net of refunds in the refund period.** Gross revenue
   counts in the completion period (Asia/Dhaka day); a succeeded
   refund subtracts its from-order portion in the period the refund
   was created, even if the order completed earlier. The from-credit
   portion was never revenue and is not subtracted. Revenue,
   dashboard, P&L and customer financials are computed for ONE
   currency at a time (BDT-labelled top level; `by_currency` for the
   rest) — currencies are never summed together.
7. **Dhaka boundaries + anchor restoration.** Billing periods advance
   on the Asia/Dhaka calendar (`addBillingIntervalInTimeZone`);
   month-end anchors restore (Jan 31 → Feb 28 → Mar 31). Renewal
   due/overdue buckets use Dhaka days, not UTC.
8. **Quantity buys quantity.** License activation limit =
   per-unit snapshot limit × quantity (unlimited sentinel excepted).
   Dashboard renewal amount is the actual pending renewal
   invoice/order total, else unit × quantity.
9. **Shares reconcile.** P&L product attribution uses largest-remainder
   allocation (`allocateMinorByWeights`) so shares sum exactly to the
   order total; fully-discounted lines fall back to equal weights and
   the total is attributed once.
10. **Currency registry validation.** New prices and custom offers must
    use an active registry currency (BDT, USD, EUR, GBP); payment and
    refund currencies must be known registry codes and match the order.

## Compatibility (migration 0030)

- Existing credit balances backfill as BDT in `credit_balances`.
- Legacy order items with quantity 1 whose unit exactly equals
  price amount + setup fee are unblended (unit = amount, setup
  snapshot written). Quantity > 1 legacy rows are NOT rewritten —
  their charged totals would no longer foot; renewal generation
  unblends them at runtime via the linked price, and only when the
  unit exactly equals amount + setup (no guessing otherwise).
- Legacy refunds backfill `from_order_minor = amount`,
  `from_credit_minor = 0` (the exact historical split is
  unrecoverable; this matches the previous revenue behaviour).
- `expenses.amount_minor` widens integer → bigint.
- Invoice items now persist `tax_amount_minor`; invoice lines foot to
  the invoice total.

## Evidence

- Failing-first tests: `apps/api/test/money-calculations-audit.test.ts`
  (pushed alone first; CI run 48097714127 failed at unit tests).
- Migration: `db/migrations/0030_money_calculations_audit.sql`.
