/**
 * Hyperdrive quota fix (2026-12-17): batch cron leases must cost
 * ONE statement to acquire all due jobs and ONE to release them
 * (was 3 per job x 4 jobs = 12/tick/env, idle).
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import {
  acquireCronLeases,
  releaseCronLeases,
} from "../src/platform/cron-lease.ts";

describe("batch cron leases (quota)", () => {
  it("acquires all jobs in one statement, held job absent", async () => {
    let calls = 0;
    const db = {
      execute: async () => {
        calls += 1;
        return {
          rows: [
            { id: "11111111-1111-1111-1111-111111111111", job_key: "outbox_drain" },
            { id: "22222222-2222-2222-2222-222222222222", job_key: "backup" },
          ],
        };
      },
    };
    const leases = await acquireCronLeases(db, [
      "outbox_drain",
      "renewal_sweep",
      "backup",
      "retention_prune",
    ]);
    assert.equal(calls, 1);
    assert.equal(leases.size, 2);
    assert.equal(leases.has("renewal_sweep"), false);
  });

  it("releases all jobs in one statement", async () => {
    let calls = 0;
    const db = {
      execute: async () => {
        calls += 1;
        return { rows: [] };
      },
    };
    await releaseCronLeases(
      db,
      new Map([
        ["outbox_drain", "11111111-1111-1111-1111-111111111111"],
        ["backup", "22222222-2222-2222-2222-222222222222"],
      ]),
      new Map([["outbox_drain", { claimed: 0 }]])
    );
    assert.equal(calls, 1);
  });

  it("empty job list costs zero statements", async () => {
    let calls = 0;
    const db = {
      execute: async () => {
        calls += 1;
        return { rows: [] };
      },
    };
    assert.equal((await acquireCronLeases(db, [])).size, 0);
    await releaseCronLeases(db, new Map(), new Map());
    assert.equal(calls, 0);
  });
});
