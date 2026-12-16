/**
 * Dispatcher-level idempotency + per-token attempt cap (Hono migration).
 *
 * ONE implementation (audit Round B H1): the copies that lived in
 * payments-approvals.ts / sites-credentials.ts are deleted; every
 * caller uses `runIdempotentCommand` (Hono context) or
 * `runIdempotentCommandWithStore` (explicit store).
 *
 * Protocol: reserve -> execute -> complete.
 * - Canonical request hash (recursively sorted keys, same as
 *   store.executeIdempotent) — key order never changes the hash.
 * - Expiry enforced: a record past `expires_at` (24h) is absent —
 *   the command runs fresh, a stored body is never replayed late.
 * - Processing lease/recovery: a `processing` record older than
 *   IDEMPOTENCY_PROCESSING_LEASE_MS is presumed crashed and is
 *   reclaimed by the retry; a fresh one answers 409 IN_PROGRESS.
 *   Terminal writes only land while this caller still owns the
 *   claim stamp, so a reclaimed record is never clobbered by the
 *   original (zombie) execution.
 * - Actor-bound scopes: the effective scope key includes the actor
 *   (staff user id from the principal, or an explicit actorId), so
 *   one actor can never replay another actor's stored response by
 *   reusing their Idempotency-Key.
 */

import { randomUUID } from "node:crypto";
import { sha256Hex } from "../platform/crypto/index.ts";
import { AppError } from "../shared/errors.ts";
import { canonicalStringify, type StackMateDataStore } from "../platform/db/store.ts";
import type { Context } from "hono";
import type { AppEnv } from "../types/context.ts";

export const IDEMPOTENCY_PROCESSING_LEASE_MS = 2 * 60 * 1000;
const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;

export async function capTokenAttempts(
  c: Context<AppEnv>,
  bucketKey: string,
  onExhausted: () => Promise<void>,
): Promise<void> {
  try {
    await c.var.store.checkRateLimit(bucketKey, 5, 60 * 60_000);
  } catch (error) {
    if (error instanceof AppError && error.code === "RATE_LIMIT_EXCEEDED") {
      await onExhausted().catch(() => {});
    }
    throw error;
  }
}

export interface IdempotentCommandOptions<T> {
  scope: string;
  key: string | null | undefined;
  payload: unknown;
  statusCode: number;
  fn: () => Promise<T>;
  /** Actor binding for the scope; defaults to the staff principal. */
  actorId?: string | null;
  redactForStore?: (body: T) => unknown;
  reissueOnReplay?: (storedBody: unknown) => Promise<T> | T;
}

export async function runIdempotentCommandWithStore<T>(
  store: StackMateDataStore,
  options: IdempotentCommandOptions<T>,
): Promise<{ status: number; body: T; replayed: boolean }> {
  const rawKey = options.key?.trim() ?? "";
  if (rawKey === "") {
    return { status: options.statusCode, body: await options.fn(), replayed: false };
  }
  if (rawKey.length < 8 || rawKey.length > 128) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Idempotency-Key header must be between 8 and 128 characters.",
      400,
    );
  }
  const actor = options.actorId?.trim();
  const scopeKey = actor ? `${options.scope}:actor:${actor}` : options.scope;
  const requestHash = sha256Hex(canonicalStringify(options.payload ?? {}));
  const findRecord = (state: typeof store.state) =>
    state.idempotency_records.find(
      (r) => r.scope_key === scopeKey && r.idempotency_key === rawKey,
    );
  const reserved = await store.withTransaction((state) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + IDEMPOTENCY_TTL_MS).toISOString();
    let existing = findRecord(state);
    // Expiry enforced: an expired record is absent (deleted here).
    if (existing && new Date(existing.expires_at).getTime() <= nowMs) {
      state.idempotency_records.splice(state.idempotency_records.indexOf(existing), 1);
      existing = undefined;
    }
    if (existing) {
      const processingAgeMs = nowMs - new Date(existing.created_at).getTime();
      const staleProcessing =
        existing.status === "processing" && processingAgeMs > IDEMPOTENCY_PROCESSING_LEASE_MS;
      if (existing.request_hash !== requestHash && !staleProcessing) {
        throw new AppError(
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency-Key was already used with a different request payload.",
          409,
        );
      }
      if (existing.status === "processing" && !staleProcessing) {
        throw new AppError(
          "IDEMPOTENCY_IN_PROGRESS",
          "A request with this Idempotency-Key is currently processing.",
          409,
        );
      }
      if (existing.status === "failed" || staleProcessing) {
        // (Re)claim: fresh lease stamp + hash/expiry for this attempt.
        existing.status = "processing";
        existing.request_hash = requestHash;
        existing.response_body = null;
        existing.response_status = options.statusCode;
        existing.created_at = nowIso;
        existing.expires_at = expiresAt;
        return { replay: false as const, claimStamp: nowIso };
      }
      return {
        replay: true as const,
        body: existing.response_body,
        status: existing.response_status,
      };
    }
    state.idempotency_records.push({
      id: randomUUID(),
      scope_key: scopeKey,
      idempotency_key: rawKey,
      request_hash: requestHash,
      status: "processing",
      response_status: options.statusCode,
      response_body: null,
      expires_at: expiresAt,
      created_at: nowIso,
    });
    return { replay: false as const, claimStamp: nowIso };
  });
  if (reserved.replay) {
    const body = options.reissueOnReplay
      ? await options.reissueOnReplay(reserved.body)
      : (reserved.body as T);
    return { status: reserved.status, body, replayed: true };
  }
  const claimStamp = reserved.claimStamp;
  let body: T;
  try {
    body = await options.fn();
  } catch (error) {
    await store
      .withTransaction((state) => {
        const rec = findRecord(state);
        if (rec && rec.status === "processing" && rec.created_at === claimStamp) {
          rec.status = "failed";
        }
      })
      .catch(() => {});
    throw error;
  }
  const storedBody = options.redactForStore ? options.redactForStore(body) : body;
  await store
    .withTransaction((state) => {
      const rec = findRecord(state);
      if (rec && rec.status === "processing" && rec.created_at === claimStamp) {
        rec.status = "completed";
        rec.response_status = options.statusCode;
        rec.response_body = storedBody;
      }
    })
    .catch(() => {});
  return { status: options.statusCode, body, replayed: false };
}

export async function runIdempotentCommand<T>(
  c: Context<AppEnv>,
  options: IdempotentCommandOptions<T>,
): Promise<{ status: number; body: T; replayed: boolean }> {
  const principal = (c.var as Partial<AppEnv["Variables"]>).principal ?? null;
  return runIdempotentCommandWithStore(c.var.store, {
    ...options,
    actorId: options.actorId ?? principal?.user.id ?? null,
  });
}
