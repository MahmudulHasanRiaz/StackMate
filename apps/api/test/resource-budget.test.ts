/**
 * Idle resource-budget regression guard (2026-12-17 Hyperdrive
 * incident: every-minute cron in prod+staging burned ~89k idle
 * queries/day, exhausting the 100k/day free quota with zero users).
 *
 * These tests fail CI if:
 *  - the modelled idle cron estimate exceeds 5000 queries/day total
 *    (prod + staging share one account quota),
 *  - any named env drops its own triggers.crons (inheritable —
 *    staging would silently inherit prod's cron),
 *  - the admin SPA gains interval polling (refetchInterval /
 *    setInterval), the other classic idle-burn source.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";

const repoRoot = join(new URL(".", import.meta.url).pathname, "..", "..", "..");

function runBudget(config: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "sm-budget-"));
  const file = join(dir, "wrangler.jsonc");
  writeFileSync(file, JSON.stringify(config));
  try {
    const out = execFileSync("node", [join(repoRoot, "scripts/resource-budget.mjs"), file], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    return { ok: true, out };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

describe("idle resource budget", () => {
  it("real wrangler config stays within the 5000/day idle budget", () => {
    const out = execFileSync(
      "node",
      [join(repoRoot, "scripts/resource-budget.mjs"), join(repoRoot, "apps/api/wrangler.jsonc")],
      { cwd: repoRoot, encoding: "utf8" }
    );
    assert.match(out, /Resource budget guard passed/);
    const total = Number(out.match(/= ~(\d+)\/day/)?.[1]);
    assert.ok(total > 0 && total <= 5000, `idle estimate ${total}/day`);
  });

  it("blocks the incident config: every-minute cron in both envs", () => {
    const r = runBudget({
      triggers: { crons: ["* * * * *"] },
      env: { staging: { triggers: { crons: ["* * * * *"] } } },
    });
    assert.equal(r.ok, false);
    assert.match(r.out, /exceeds budget 5000\/day/);
  });

  it("blocks staging inheriting prod cron (missing env triggers)", () => {
    const r = runBudget({
      triggers: { crons: ["*/5 * * * *"] },
      env: { staging: { routes: [] } },
    });
    assert.equal(r.ok, false);
    assert.match(r.out, /env\.staging\.triggers\.crons missing/);
  });

  it("blocks unmodelled cron expressions instead of estimating zero", () => {
    const r = runBudget({
      triggers: { crons: ["*/5 * * * 1"] },
      env: { staging: { triggers: { crons: ["0 * * * *"] } } },
    });
    assert.equal(r.ok, false);
    assert.match(r.out, /unmodelled cron/);
  });

  it("admin SPA has no interval polling (idle burn source)", () => {
    const srcDir = join(repoRoot, "apps/admin/src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = readFileSync(path, "utf8");
          if (/refetchInterval\s*:|\bsetInterval\s*\(/.test(text)) offenders.push(path);
        }
      }
    };
    walk(srcDir);
    assert.deepEqual(offenders, [], `polling found in: ${offenders.join(", ")}`);
  });
});
