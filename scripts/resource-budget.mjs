#!/usr/bin/env node
/**
 * Idle resource-budget guard (2026-12-17 Hyperdrive incident).
 *
 * Why this exists: prod+staging every-minute cron burned ~89k idle
 * Hyperdrive queries/day and exhausted the 100k/day free quota with
 * zero users. CI must fail BEFORE that class of change ships again.
 *
 * Model: idle tick query cost, counted from scheduled.ts code paths
 * (updated 2026-12-18 quota fix: cron store is targeted — no full
 * load, no signing fingerprint when idle; close-path ROLLBACK only
 * when a transaction is open; retention cleanup is one statement).
 * Every remaining query, justified:
 *   base tick = 4
 *     1 lease-probe ROLLBACK on cached client (poisoned-client guard;
 *       targeted creation runs no other creation query when warm)
 *     1 batched lease acquire (all due jobs, one statement)
 *     1 outbox claim UPDATE (the actual work check; full state loads
 *       lazily ONLY when this claims events)
 *     1 batched lease release (run summaries, one statement)
 *   backup-due tick (minute % 15 == 0) = +1 settings SELECT
 *     (is a backup due? schedule is admin-configured HH:MM)
 *   hourly tick (minute == 0) = +6
 *     renewal sweep tx = 5 (BEGIN, SET LOCAL, advisory lock,
 *       full load, COMMIT — expiry/reminders are date-level, hourly
 *       is ample)
 *     retention/expiry cleanup = 1 (one CTE statement, all tables;
 *       config-gated retention deletes add only when enabled —
 *       Batch B 2026-12-20 folds them into one CTE statement too,
 *       two only when webhook+outbox pruning are both enabled, so
 *       the idle model below is unchanged)
 * Per-request (not idle) Batch B accounting: targeted admin request
 * = principal+rate-limit CTE (1) + list (1 for customers/products/
 * invoices/installments/tickets/activity; window-count elsewhere);
 * Bearer session+principal+rate = 1; full-load admin principal
 * comes from loaded state (0) with rate-limit its own statement.
 * Better Auth getSession (cookie path) is unchanged by design.
 * SMTP settings load only when reminders are due (not idle cost).
 *
 * Budget: total idle estimate (prod + staging, shared account quota)
 * must stay <= 5000 queries/day. Current config estimates ~1.7k.
 * Raising cron frequency or per-tick cost past the budget fails CI;
 * raise the budget only with a written justification here.
 *
 * Usage: node scripts/resource-budget.mjs [wrangler.jsonc]
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const IDLE_DAILY_BUDGET = 5000;
export const BASE_TICK_QUERIES = 4;
export const BACKUP_TICK_QUERIES = 1;
export const HOURLY_TICK_QUERIES = 6;

/** Idle queries for one tick firing at the given UTC minute. */
export function tickQueries(minute) {
  let q = BASE_TICK_QUERIES;
  if (minute % 15 === 0) q += BACKUP_TICK_QUERIES;
  if (minute === 0) q += HOURLY_TICK_QUERIES;
  return q;
}

/**
 * Minutes of the hour a cron expression fires on. Supports the
 * shapes this repo uses: "*", "*\/n", "a", "a,b,c", "a-b", "a-b/n".
 * Throws on anything else so an unmodelled expression fails closed
 * instead of silently estimating zero.
 */
export function cronMinutes(expr) {
  const fields = String(expr).trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`unmodelled cron expression: ${expr}`);
  const [minuteField, hourField] = fields;
  const minutes = expandField(minuteField, 0, 59, expr);
  const hours = expandField(hourField, 0, 23, expr);
  // Remaining fields (dom/month/dow) must be "*" — anything narrower
  // only reduces ticks, but we refuse to guess: fail closed.
  if (fields.slice(2).some((f) => f !== "*")) {
    throw new Error(`unmodelled cron expression (dom/month/dow must be *): ${expr}`);
  }
  return { minutes, ticksPerDay: minutes.length * hours.length };
}

function expandField(field, lo, hi, expr) {
  const out = new Set();
  for (const part of field.split(",")) {
    const [range, stepRaw] = part.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`unmodelled cron: ${expr}`);
    let start = lo;
    let end = hi;
    if (range !== "*") {
      const [a, b] = range.split("-");
      start = Number(a);
      end = b === undefined ? start : Number(b);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < lo || end > hi || end < start) {
        throw new Error(`unmodelled cron: ${expr}`);
      }
    }
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

/** Idle queries/day for a list of cron expressions. */
export function idleQueriesPerDay(crons) {
  let total = 0;
  for (const expr of crons ?? []) {
    const { minutes, ticksPerDay } = cronMinutes(expr);
    const perHourBlock = minutes.reduce((sum, m) => sum + tickQueries(m), 0);
    total += perHourBlock * (ticksPerDay / minutes.length);
  }
  return total;
}

export function parseJsonc(raw) {
  let stripped = "";
  let inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) {
      stripped += c;
      if (c === "\\") stripped += raw[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; stripped += c; continue; }
    if (c === "/" && raw[i + 1] === "/") { while (i < raw.length && raw[i] !== "\n") i++; stripped += "\n"; continue; }
    stripped += c;
  }
  return JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1"));
}

/**
 * Evaluate a parsed wrangler config. Returns { errors, prod, staging,
 * total } — errors non-empty means CI/deploy must fail.
 */
export function evaluateResourceBudget(config) {
  const errors = [];
  const prodCrons = config.triggers?.crons;
  if (!Array.isArray(prodCrons) || prodCrons.length === 0) {
    errors.push("triggers.crons missing: production cron must be explicit so its idle cost is modelled.");
  }
  // triggers is INHERITABLE: env.staging without its own triggers
  // silently inherits prod's cron (the 2026-12-17 incident). Every
  // named env must declare its own crons.
  for (const [envName, envCfg] of Object.entries(config.env ?? {})) {
    if (!Array.isArray(envCfg?.triggers?.crons)) {
      errors.push(
        `env.${envName}.triggers.crons missing: triggers are inheritable, so ${envName} would silently inherit the production cron and double idle query burn.`
      );
    }
  }
  let prod = 0;
  let staging = 0;
  try {
    prod = idleQueriesPerDay(prodCrons ?? []);
    staging = idleQueriesPerDay(config.env?.staging?.triggers?.crons ?? []);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  const total = prod + staging;
  if (total > IDLE_DAILY_BUDGET) {
    errors.push(
      `idle cron estimate ${total} queries/day (prod ${prod} + staging ${staging}) exceeds budget ${IDLE_DAILY_BUDGET}/day. ` +
      `Lower cron frequency or per-tick cost; do not raise the budget without justification in scripts/resource-budget.mjs.`
    );
  }
  return { errors, prod, staging, total, budget: IDLE_DAILY_BUDGET };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const path = process.argv[2] ?? "apps/api/wrangler.jsonc";
  const config = parseJsonc(await readFile(path, "utf8"));
  const r = evaluateResourceBudget(config);
  console.log(
    `Idle cron budget: prod ~${r.prod}/day + staging ~${r.staging}/day = ~${r.total}/day (budget ${r.budget}/day).`
  );
  if (r.errors.length > 0) {
    for (const e of r.errors) console.error(`RESOURCE BUDGET FAIL: ${e}`);
    process.exit(1);
  }
  console.log("Resource budget guard passed.");
}
