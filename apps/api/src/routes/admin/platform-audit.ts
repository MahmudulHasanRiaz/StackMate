/**
 * Admin audit routes (Hono) — Hono migration Phase 1.
 *
 * Split out of platform.ts (500-line cap). Audit logs + scheduled
 * jobs. Converted verbatim from app.ts (baseline feat e382d65).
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
import { sql } from "drizzle-orm";
import {
  createCollectionEnvelope,
  createSuccessEnvelope,
  decodeCursor,
  encodeCursor,
  formatDisplayDateTimeDDMMYYYY,
} from "../../../../../packages/contracts/src/index.ts";
import { resolveAuditResourceDisplayName } from "../../modules/audit/service.ts";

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

function collection<T>(
  c: Context<AppEnv>,
  items: T[],
  nextCursor: string | null = null,
  status = 200,
  total?: number
): Response {
  return c.json(
    createCollectionEnvelope(items, nextCursor, c.var.requestId, total),
    status as ContentfulStatusCode
  );
}

function parseListQuery(query: Record<string, string | undefined>): {
  q: string;
  limit: number;
  page: number;
} {
  const q = query.q?.trim().toLowerCase() ?? "";
  const rawLimit = Number(query.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), 100)
      : 25;
  const rawPage = Number(query.page);
  const page =
    Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  return { q, limit, page };
}

function applyListPage<T>(items: T[], limit: number, page: number): T[] {
  return items.slice((page - 1) * limit, page * limit);
}

function pagedCollection<T>(
  c: Context<AppEnv>,
  filtered: T[],
  limit: number,
  page = 1,
  nextCursor: string | null = null,
  status = 200
): Response {
  return collection(
    c,
    applyListPage(filtered, limit, page),
    nextCursor,
    status,
    filtered.length
  );
}

const includesQuery = (
  haystack: string | null | undefined,
  q: string
): boolean => (!q ? true : (haystack ?? "").toLowerCase().includes(q));

function applyCursorPage<T extends { id: string; created_at: string }>(
  sortedDesc: T[],
  limit: number,
  cursor: string | null
): { page: T[]; nextCursor: string | null } {
  let start = 0;
  if (cursor !== null && cursor !== "") {
    let decoded: { created_at: string; id: string };
    try {
      decoded = decodeCursor(cursor);
    } catch {
      throw new AppError("VALIDATION_ERROR", "Malformed pagination cursor.", 400);
    }
    start = sortedDesc.findIndex(
      (row) =>
        row.created_at < decoded.created_at ||
        (row.created_at === decoded.created_at && row.id < decoded.id)
    );
    if (start === -1) return { page: [], nextCursor: null };
  }
  const page = sortedDesc.slice(start, start + limit);
  const nextCursor =
    page.length === limit && start + limit < sortedDesc.length
      ? encodeCursor({
          created_at: page[page.length - 1]!.created_at,
          id: page[page.length - 1]!.id,
        })
      : null;
  return { page, nextCursor };
}

// Newest-first sort shared by the cursor-paged lists (created_at
// DESC, id DESC tiebreak — the same order applyCursorPage assumes).

function sortNewestFirst<T extends { id: string; created_at: string }>(
  items: T[]
): T[] {
  return [...items].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}


const escapeLike = (v: string): string =>
  v.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");

type ExecuteDb = {
  execute: (query: unknown) => Promise<{ rows?: Array<Record<string, unknown>> }>;
};
function drizzleDbOf(store: unknown): ExecuteDb | null {
  const db = (store as { drizzleDb?: unknown }).drizzleDb;
  return db ? (db as ExecuteDb) : null;
}
const toIsoOrNull = (v: unknown): string | null =>
  v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null;

export function registerAdminPlatformAuditRoutes(app: Hono<AppEnv>): void {
  app.get("/api/v1/admin/audit-logs", async (c) => {
    const store = c.var.store;
    const env = c.var.env;
    const principal = requirePrincipal(c);
    const requestId = c.var.requestId;
    await assertStaffPermissionAudited(store, principal, "audit_logs.read", requestId);
    const query = c.req.query();
    const { q, limit, page } = parseListQuery(query);
    const actionFilter = query.action;
    const resourceFilter = query.resource;
    const outcomeFilter = query.outcome;
    const actorFilter = query.actor;
    // Round C: actor_type is a real server filter now (SPA already sent it).
    const actorTypeFilter = query.actor_type;
    const cursorParam = query.cursor ?? null;

    const db = drizzleDbOf(store);
    if (db) {
      // H4 targeted SQL list — complete history, never the capped
      // full-state window. Display names resolve from the row's own
      // changes payload only (seed state must never be read here);
      // the SPA falls back to client maps / short id.
      const conditions = [sql`TRUE`];
      if (actionFilter) conditions.push(sql`action = ${actionFilter}`);
      if (resourceFilter) conditions.push(sql`resource_type = ${resourceFilter}`);
      if (outcomeFilter) conditions.push(sql`outcome = ${outcomeFilter}`);
      if (actorFilter) conditions.push(sql`actor_user_id = ${actorFilter}`);
      if (actorTypeFilter) conditions.push(sql`actor_type = ${actorTypeFilter}`);
      if (q) {
        const like = `%${escapeLike(q)}%`;
        conditions.push(sql`(action ILIKE ${like} OR resource_type ILIKE ${like} OR resource_id ILIKE ${like} OR actor_user_id ILIKE ${like} OR actor_type ILIKE ${like})`);
      }
      const where = sql.join(conditions, sql` AND `);
      let cursorCondition = sql``;
      if (cursorParam !== null && cursorParam !== "") {
        let decoded: { created_at: string; id: string };
        try { decoded = decodeCursor(cursorParam); }
        catch { throw new AppError("VALIDATION_ERROR", "Malformed pagination cursor.", 400); }
        cursorCondition = sql` AND (created_at, id) < (${decoded.created_at}::timestamptz, ${decoded.id}::uuid)`;
      }
      const offset = cursorParam !== null ? 0 : (page - 1) * limit;
      const [rowsRes, countRes] = await Promise.all([
        db.execute(sql`SELECT id, actor_type, actor_user_id, integrated_site_id, action,
                              resource_type, resource_id, outcome, request_id, changes, created_at
                         FROM audit_logs WHERE ${where}${cursorCondition}
                        ORDER BY created_at DESC, id DESC
                        LIMIT ${limit + 1} OFFSET ${offset}`),
        db.execute(sql`SELECT count(*)::int AS value FROM audit_logs WHERE ${where}`),
      ]);
      const rows = rowsRes.rows ?? [];
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map((r) => {
        const createdAt = toIsoOrNull(r.created_at) ?? "";
        const changes = (r.changes as Record<string, unknown> | null) ?? null;
        return {
          id: String(r.id),
          actor_type: r.actor_type,
          actor_user_id: r.actor_user_id ?? null,
          integrated_site_id: r.integrated_site_id ?? null,
          action: r.action,
          resource_type: r.resource_type,
          resource_id: r.resource_id,
          outcome: r.outcome,
          request_id: r.request_id ?? null,
          changes,
          created_at: createdAt,
          resource_display_name: resolveAuditResourceDisplayName(
            new Proxy({}, { get: () => [] }) as never,
            String(r.resource_type), String(r.resource_id),
            (r.actor_user_id as string | null) ?? null, changes
          ),
          created_date_display: formatDisplayDateTimeDDMMYYYY(createdAt, env.DEFAULT_TIMEZONE),
        };
      });
      const nextCursor = hasMore && items.length > 0
        ? encodeCursor({ created_at: items[items.length - 1]!.created_at, id: items[items.length - 1]!.id })
        : null;
      return collection(c, items, nextCursor, 200, Number(countRes.rows?.[0]?.value ?? 0));
    }

    const items = store.state.audit_logs
      .filter((a) => (!actionFilter ? true : a.action === actionFilter))
      .filter((a) => (!resourceFilter ? true : a.resource_type === resourceFilter))
      .filter((a) => (!outcomeFilter ? true : a.outcome === outcomeFilter))
      .filter((a) => (!actorFilter ? true : a.actor_user_id === actorFilter))
      .filter((a) => (!actorTypeFilter ? true : a.actor_type === actorTypeFilter))
      .map((a) => ({
        ...a,
        resource_display_name: resolveAuditResourceDisplayName(
          store.state, a.resource_type, a.resource_id, a.actor_user_id, a.changes,
        ),
        created_date_display: formatDisplayDateTimeDDMMYYYY(a.created_at, env.DEFAULT_TIMEZONE),
      }))
      .filter((a) =>
        includesQuery(a.action, q) || includesQuery(a.resource_type, q) ||
        includesQuery(a.resource_id, q) || includesQuery(a.actor_user_id, q) ||
        includesQuery(a.actor_type, q) || includesQuery(a.resource_display_name, q));
    if (cursorParam !== null) {
      const { page: cursorPage, nextCursor } = applyCursorPage(sortNewestFirst(items), limit, cursorParam);
      return collection(c, cursorPage, nextCursor, 200, items.length);
    }
    return pagedCollection(c, sortNewestFirst(items), limit, page);
  });

  // E-21: scheduled-jobs visibility (PRD §22) — runs of the
  // every-minute cron (outbox drain + renewal sweep) and any
  // other scheduled job, read DIRECTLY from the
  // scheduled_job_runs table (Worker C: db/schema/jobs.ts —
  // id, job_key, started_at, finished_at, status, summary,
  // error; index on (job_key, started_at DESC)). Never through
  // the store load. No drizzleDb (in-memory store) → 503; table
  // not migrated yet (42P01) → 503 with a plain message, never
  // a 500. Response: collection of { job_key, started_at,
  // finished_at, status, summary }.


  app.get("/api/v1/admin/jobs", async (c) => {
    const store = c.var.store;
    const principal = requirePrincipal(c);
    const requestId = c.var.requestId;
    await assertStaffPermissionAudited(store, principal, "audit_logs.read", requestId);
    const { q, limit, page } = parseListQuery(c.req.query());
    const statusFilter = c.req.query().status;
    const maybeDrizzle = store as unknown as { drizzleDb?: unknown };
    if (!maybeDrizzle.drizzleDb) {
      throw new AppError(
        "STORE_UNAVAILABLE",
        "Scheduled jobs require a database.",
        503
      );
    }
    const db = maybeDrizzle.drizzleDb as {
      execute: (query: unknown) => Promise<unknown>;
    };
    const offset = (page - 1) * limit;
    let rows: Array<Record<string, unknown>>;
    let total: number;
    try {
      const conditions = [sql`TRUE`];
      if (statusFilter) conditions.push(sql`status = ${statusFilter}`);
      if (q) {
        const like = `%${escapeLike(q)}%`;
        conditions.push(sql`(job_key ILIKE ${like} OR status ILIKE ${like} OR error ILIKE ${like})`);
      }
      const where = sql.join(conditions, sql` AND `);
      const rowsRes = (await db.execute(
        sql`SELECT id, job_key, started_at, finished_at, status, summary, error
             FROM scheduled_job_runs
             WHERE ${where}
             ORDER BY started_at DESC, id DESC
             LIMIT ${limit} OFFSET ${offset}`
      )) as unknown as { rows?: Array<Record<string, unknown>> };
      rows = rowsRes.rows ?? [];
      const countRes = (await db.execute(
        sql`SELECT count(*) AS value FROM scheduled_job_runs WHERE ${where}`
      )) as unknown as { rows?: Array<Record<string, unknown>> };
      total = Number(countRes.rows?.[0]?.value ?? 0);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "42P01") {
        throw new AppError(
          "STORE_UNAVAILABLE",
          "Scheduled jobs are not available yet (scheduled_job_runs is not migrated).",
          503
        );
      }
      throw err;
    }
    const toIso = (v: unknown): string | null =>
      v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null;
    return collection(
      c,
      rows.map((r) => ({
        id: r.id ?? null,
        job_key: r.job_key ?? null,
        started_at: toIso(r.started_at),
        finished_at: toIso(r.finished_at),
        status: r.status ?? null,
        summary: (r.summary as Record<string, unknown> | null) ?? null,
        error: r.error ?? null,
      })),
      null,
      200,
      total
    );
  });

}
