/**
 * Connection-cache park safety (prod 2026-12-16 root cause).
 *
 * Intermittent first-attempt 500s across actions (media delete /
 * upload / content, others), retry succeeding: `parkCachedClient`
 * deleted AND ENDED the existing entry whenever it was not an idle
 * healthy client — including when it was LEASED by a request still
 * in flight. A concurrent fresh-client request finishing first
 * (dashboard pages fire parallel requests) therefore killed the
 * leased request's pg client mid-handler; its next query failed
 * ("Client was closed and is not queryable") as a 500, and the
 * manual retry — on a fresh/healthy client — succeeded.
 *
 * These tests pin the invariant with fake clients (no DB needed):
 * parking must never end or evict a leased entry.
 */
import { describe, it, afterEach } from "vitest";
import assert from "node:assert/strict";
import type { Client } from "pg";
import {
  drainConnectionCache,
  isConnectionError,
  parkCachedClient,
  releaseCachedClient,
  tryAcquireCachedClient,
} from "../src/platform/db/connection-cache.ts";

interface FakeClient {
  ended: boolean;
  on: (event: string, cb: () => void) => void;
  end: () => Promise<void>;
  connection: { stream: { destroyed: boolean } };
}

function fakeClient(): FakeClient {
  const fake: FakeClient = {
    ended: false,
    on: () => {},
    end: async () => {
      fake.ended = true;
    },
    connection: { stream: { destroyed: false } },
  };
  return fake;
}

const asClient = (fake: FakeClient): Client => fake as unknown as Client;
const CONN = "postgres://cache-park-test/db";

describe("connection cache park safety", () => {
  afterEach(() => {
    drainConnectionCache();
  });

  it("parking a fresh client never ends the leased in-flight client", () => {
    const leased = fakeClient();
    assert.equal(parkCachedClient(CONN, asClient(leased)), true);
    // Request A leases the parked client.
    assert.equal(tryAcquireCachedClient(CONN), asClient(leased));
    // Request B (concurrent, fresh client) finishes first and parks.
    const fresh = fakeClient();
    assert.equal(
      parkCachedClient(CONN, asClient(fresh)),
      false,
      "park must be refused while the slot's entry is leased"
    );
    assert.equal(
      leased.ended,
      false,
      "the leased in-flight client must NOT be ended by another request's park"
    );
    // A finishes and releases; the same client is reusable.
    releaseCachedClient(asClient(leased));
    assert.equal(tryAcquireCachedClient(CONN), asClient(leased));
    releaseCachedClient(asClient(leased));
  });

  it("parking still replaces a dead idle entry", () => {
    const dead = fakeClient();
    assert.equal(parkCachedClient(CONN, asClient(dead)), true);
    dead.connection.stream.destroyed = true;
    const alive = fakeClient();
    assert.equal(parkCachedClient(CONN, asClient(alive)), true);
    assert.equal(dead.ended, true, "dead idle entry is ended on replace");
    assert.equal(tryAcquireCachedClient(CONN), asClient(alive));
    releaseCachedClient(asClient(alive));
  });

  it("query timeouts count as connection errors (probe retry path)", () => {
    assert.equal(isConnectionError(new Error("Query read timeout")), true);
    assert.equal(
      isConnectionError(new Error("Client was closed and is not queryable")),
      true
    );
    assert.equal(isConnectionError(new Error("syntax error at or near")), false);
  });
});
