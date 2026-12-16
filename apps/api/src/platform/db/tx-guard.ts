/**
 * Transaction leak guard (live incident 2026-12-16, Deploy Staging
 * run 49808049347): a session sat `idle in transaction` for 12+
 * minutes holding ACCESS SHARE on general_settings (plus the writer
 * advisory lock), blocking migration 0035's ACCESS EXCLUSIVE and
 * hanging sign-out's withTransaction on the advisory lock.
 *
 * Root cause: every BEGIN in the codebase is paired with COMMIT /
 * ROLLBACK in a finally, so no normal or error path leaks — but
 * nothing bounded the transaction if the Worker invocation was
 * killed mid-transaction (CPU/wall limit, disconnect, deploy) or a
 * ROLLBACK itself failed: close() then parked/released the client
 * into the connection cache without verifying the transaction had
 * ended, and Hyperdrive kept the origin session idle-in-transaction
 * indefinitely (no idle_in_transaction_session_timeout anywhere).
 *
 * Fix, three layers:
 * 1. Every app transaction sets LOCAL timeouts right after BEGIN
 *    (SET LOCAL survives Hyperdrive pooling; startup `options` may
 *    not): idle-in-transaction 30s kills a leaked/abandoned tx and
 *    releases its locks; lock_timeout 15s makes advisory-lock
 *    waiters fail fast instead of hanging (sign-out); statement
 *    timeout 60s bounds any single query. Normal transactions here
 *    are sync fn + diff-persist (sub-second to a few seconds), so
 *    30s idle is generous headroom, never hit in healthy flow.
 * 2. Fresh connections also carry the same values as startup
 *    options (covers Better Auth / Drizzle db.transaction on the
 *    shared client, which does not go through beginGuardedTransaction).
 * 3. close() never parks/releases a client whose transaction is
 *    still open or whose ROLLBACK failed (poisoned) — it ends it;
 *    and leasing a cached client first issues a harmless ROLLBACK
 *    to clear any inherited transaction before use.
 */

export const TX_IDLE_TIMEOUT_MS = 30_000;

/**
 * Client-side pg `query_timeout` for request-path clients. The
 * startup `statement_timeout` above may not survive Hyperdrive
 * pooling (see header), so without this a query on a half-open
 * socket hangs until the browser aborts (prod 2026-12-16: media
 * content request hung and was canceled). 60s matches the server
 * statement timeout, so no healthy query is cut earlier than the
 * server would cut it; a timed-out client is poisoned/discarded by
 * the close path, never re-parked.
 */
export const PG_QUERY_TIMEOUT_MS = 60_000;

/**
 * Per-query timeout for lease probes (ROLLBACK / SELECT 1 on a
 * leased cached client) and the close-path ROLLBACK: these are
 * no-op round trips, so 5s is generous, and a half-open socket
 * fails fast into the discard-and-retry-fresh path instead of
 * hanging the request.
 */
export const PG_PROBE_TIMEOUT_MS = 5_000;
export const TX_LOCK_TIMEOUT_MS = 15_000;
export const TX_STATEMENT_TIMEOUT_MS = 60_000;

/** Startup-parameter form for pg.Client `options`. */
export const PG_SESSION_OPTIONS =
  `-c idle_in_transaction_session_timeout=${TX_IDLE_TIMEOUT_MS} ` +
  `-c lock_timeout=${TX_LOCK_TIMEOUT_MS} ` +
  `-c statement_timeout=${TX_STATEMENT_TIMEOUT_MS}`;

export interface TxClient {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}

/**
 * BEGIN + LOCAL timeouts. `idleTimeoutMs` override exists for tests
 * proving the server actually terminates an idle transaction.
 */
export async function beginGuardedTransaction(
  client: TxClient,
  idleTimeoutMs: number = TX_IDLE_TIMEOUT_MS
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(
      `SET LOCAL idle_in_transaction_session_timeout = '${idleTimeoutMs}ms'; ` +
        `SET LOCAL lock_timeout = '${TX_LOCK_TIMEOUT_MS}ms'; ` +
        `SET LOCAL statement_timeout = '${TX_STATEMENT_TIMEOUT_MS}ms'`
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
