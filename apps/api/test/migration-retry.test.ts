import { describe, expect, it, vi } from "vitest";

// scripts/migration-retry.mjs: DDL lock-timeout (55P03) retry for
// the migration runner. Migration 0035 failed twice in deploy run
// 49804124364 because the live app holds ACCESS SHARE across its
// whole withTransaction span; the runner must retry briefly rather
// than queue-block the app behind one long ACCESS EXCLUSIVE wait.
// @ts-expect-error plain .mjs helper, no type declarations
import { isLockTimeoutError, withLockRetry } from "../../../scripts/migration-retry.mjs";

const lockError = () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
const noSleep = async () => {};

describe("migration lock retry", () => {
  it("identifies only 55P03 as retryable", () => {
    expect(isLockTimeoutError(lockError())).toBe(true);
    expect(isLockTimeoutError(Object.assign(new Error("x"), { code: "23505" }))).toBe(false);
    expect(isLockTimeoutError(new Error("x"))).toBe(false);
    expect(isLockTimeoutError(null)).toBe(false);
  });

  it("retries 55P03 with backoff until the DDL lands", async () => {
    let calls = 0;
    const onRetry = vi.fn();
    const result = await withLockRetry(
      async () => {
        calls += 1;
        if (calls < 4) throw lockError();
        return "applied";
      },
      { attempts: 15, sleep: noSleep, random: () => 1, onRetry }
    );
    expect(result).toBe("applied");
    expect(calls).toBe(4);
    expect(onRetry).toHaveBeenCalledTimes(3);
    // Backoff grows: 2s, 4s, 8s at random()=1.
    expect(onRetry.mock.calls.map((c) => c[0].delayMs)).toEqual([2000, 4000, 8000]);
  });

  it("fails closed immediately on non-lock errors", async () => {
    let calls = 0;
    await expect(
      withLockRetry(
        async () => {
          calls += 1;
          throw Object.assign(new Error("syntax error"), { code: "42601" });
        },
        { attempts: 15, sleep: noSleep }
      )
    ).rejects.toThrow("syntax error");
    expect(calls).toBe(1);
  });

  it("gives up after the bounded attempt count", async () => {
    let calls = 0;
    await expect(
      withLockRetry(
        async () => {
          calls += 1;
          throw lockError();
        },
        { attempts: 3, sleep: noSleep }
      )
    ).rejects.toMatchObject({ code: "55P03" });
    expect(calls).toBe(3);
  });
});
