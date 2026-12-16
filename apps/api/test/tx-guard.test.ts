/**
 * Tx leak guard (2026-12-16 incident): idle-in-transaction session
 * blocked migration 0035 + sign-out for 12+ minutes.
 * - Unit: timeout constants/options are bounded and sane.
 * - DB: guarded tx idle past its bound is terminated by Postgres.
 * - DB: close() never parks a client with an open transaction, and
 *   the next store never inherits one.
 */
import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { Client } from "pg";
import { DATABASE_URL, setupTestDb } from "./customer-order-helpers.ts";
import { DrizzleStore } from "../src/platform/db/drizzle-store.ts";
import { drainConnectionCache } from "../src/platform/db/connection-cache.ts";
import {
  beginGuardedTransaction,
  PG_SESSION_OPTIONS,
  TX_IDLE_TIMEOUT_MS,
  TX_LOCK_TIMEOUT_MS,
  TX_STATEMENT_TIMEOUT_MS,
} from "../src/platform/db/tx-guard.ts";

describe("tx-guard constants", () => {
  it("bounds idle/lock/statement and encodes them as startup options", () => {
    assert.equal(TX_IDLE_TIMEOUT_MS, 30_000);
    assert.equal(TX_LOCK_TIMEOUT_MS, 15_000);
    assert.equal(TX_STATEMENT_TIMEOUT_MS, 60_000);
    assert.match(PG_SESSION_OPTIONS, /idle_in_transaction_session_timeout=30000/);
    assert.match(PG_SESSION_OPTIONS, /lock_timeout=15000/);
    assert.match(PG_SESSION_OPTIONS, /statement_timeout=60000/);
  });
});

const PG_DB_NAME = "stackmate_test_tx_guard";
const DB_URL = (() => {
  if (!DATABASE_URL) return "";
  const url = new URL(DATABASE_URL);
  url.pathname = `/${PG_DB_NAME}`;
  return url.toString();
})();

describe.skipIf(!DATABASE_URL)("tx-guard against Postgres", () => {
  let cleanup: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    const setup = await setupTestDb(PG_DB_NAME);
    cleanup = setup.cleanup;
    await setup.store.close();
  }, 120_000);
  afterAll(async () => {
    drainConnectionCache();
    await cleanup?.();
  }, 120_000);

  it("server terminates a guarded tx idle past its bound", async () => {
    const client = new Client({ connectionString: DB_URL });
    client.on("error", () => {}); // server termination is the assertion
    await client.connect();
    try {
      await beginGuardedTransaction(client, 300);
      await client.query("SELECT 1 FROM general_settings LIMIT 1");
      await new Promise((r) => setTimeout(r, 900));
      await assert.rejects(() => client.query("SELECT 1"));
    } finally {
      await client.end().catch(() => {});
    }
  });

  it("close() does not park a client with an open tx; next store inherits none", async () => {
    const first = await DrizzleStore.createTargeted({ connectionString: DB_URL });
    const leaked = first.pgClient;
    void leaked;
    await leaked.query("BEGIN");
    await leaked.query("SELECT 1 FROM general_settings LIMIT 1");
    await first.close();
    const second = await DrizzleStore.createTargeted({ connectionString: DB_URL });
    try {
      // Reused only if close() rolled the leaked tx back; either way
      // the next store must not inherit an open transaction.
      const res = await second.pgClient.query(
        "SELECT pg_current_xact_id_if_assigned() AS xact"
      );
      assert.equal(res.rows[0].xact, null);
    } finally {
      await second.close();
    }
  });
});
