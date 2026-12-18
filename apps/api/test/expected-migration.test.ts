// /ready expected migration must derive from the migration journal,
// never a hardcoded tag: 0038 shipped while app.ts still expected
// 0037, so /ready reported not_ready after a successful migration.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EXPECTED_MIGRATION } from "../src/app.ts";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const journal = JSON.parse(
  fs.readFileSync(path.join(root, "db/migrations/meta/_journal.json"), "utf8")
) as { entries: { idx: number; tag: string }[] };

describe("EXPECTED_MIGRATION", () => {
  it("equals the journal's latest entry", () => {
    const latest = journal.entries[journal.entries.length - 1]!;
    expect(EXPECTED_MIGRATION).toBe(latest.tag);
  });

  it("journal entries are idx-ordered so 'latest' is well-defined", () => {
    const idx = journal.entries.map((e) => e.idx);
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
    expect(new Set(journal.entries.map((e) => e.tag)).size).toBe(idx.length);
  });

  it("app.ts contains no hardcoded migration tag", () => {
    const src = fs.readFileSync(path.join(root, "apps/api/src/app.ts"), "utf8");
    expect(src).not.toMatch(/"\d{4}_[a-z0-9_]+"/);
    expect(src).toContain("db/migrations/meta/_journal.json");
  });
});
