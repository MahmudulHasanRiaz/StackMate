import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/**
 * Guard for migration / pre-deploy-backup DB URLs
 * (scripts/migration-url-guard.mjs, used by both deploy workflows,
 * scripts/migrate.mjs and scripts/pre-deploy-backup.mjs).
 *
 * Session mode only: Supabase direct (db.<ref>.supabase.co:5432) or
 * session pooler (*.pooler.supabase.com:5432, IPv4 — required from
 * GitHub Actions, which has no IPv6). Neon, transaction pooler
 * (6543) and Hyperdrive are always rejected. All URLs below are
 * fake; the guard must never print the connection string.
 */
function runGuard(url: string | undefined, requireSupabase = true, expectedRef?: string) {
  try {
    const stdout = execFileSync(
      "node",
      [
        "scripts/migration-url-guard.mjs",
        ...(requireSupabase ? ["--require-supabase"] : []),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GUARD_URL: url ?? "",
          GUARD_LABEL: "TEST_SECRET",
          GUARD_EXPECTED_REF: expectedRef ?? "",
        },
      }
    );
    return { status: 0, output: stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      output: `${e.stdout ?? ""}${e.stderr ?? ""}`,
    };
  }
}

describe("migration-url-guard", () => {
  it("accepts the Supabase session pooler on 5432 (IPv4/CI)", () => {
    const r = runGuard(
      "postgresql://postgres.fakeref:fakepass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres"
    );
    expect(r.status).toBe(0);
    expect(r.output).not.toContain("fakepass");
  });

  it("accepts the Supabase direct host on 5432", () => {
    const r = runGuard(
      "postgresql://postgres:fakepass@db.fakeref.supabase.co:5432/postgres"
    );
    expect(r.status).toBe(0);
  });

  it("rejects the transaction pooler on 6543", () => {
    const r = runGuard(
      "postgresql://postgres.fakeref:fakepass@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres"
    );
    expect(r.status).toBe(1);
    expect(r.output).toContain("6543");
    expect(r.output).not.toContain("fakepass");
  });

  it("rejects Neon", () => {
    const r = runGuard(
      "postgresql://user:fakepass@ep-fake-pooler.ap-southeast-1.aws.neon.tech/neondb"
    );
    expect(r.status).toBe(1);
    expect(r.output).toContain("Neon");
  });

  it("rejects Hyperdrive and unknown hosts when Supabase is required", () => {
    expect(
      runGuard("postgresql://user:fakepass@fake.hyperdrive.example:5432/db")
        .status
    ).toBe(1);
    expect(
      runGuard("postgresql://user:fakepass@db.example.com:5432/db").status
    ).toBe(1);
  });

  it("rejects an unset secret, accepts localhost without --require-supabase", () => {
    expect(runGuard(undefined).status).toBe(1);
    expect(
      runGuard("postgresql://postgres:postgres@127.0.0.1:5432/stackmate_test", false)
        .status
    ).toBe(0);
  });
  it("rejects a valid URL for the WRONG project ref (staging secret in prod)", () => {
    const r = runGuard(
      "postgresql://postgres.stagingref:fakepass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres",
      true,
      "prodref"
    );
    expect(r.status).toBe(1);
    expect(r.output).toContain("stagingref");
    expect(r.output).toContain("prodref");
    expect(r.output).not.toContain("fakepass");
  });

  it("accepts matching ref via pooler username and direct host", () => {
    expect(
      runGuard(
        "postgresql://postgres.prodref:fakepass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres",
        true,
        "prodref"
      ).status
    ).toBe(0);
    expect(
      runGuard(
        "postgresql://postgres:fakepass@db.prodref.supabase.co:5432/postgres",
        true,
        "prodref"
      ).status
    ).toBe(0);
    expect(
      runGuard(
        "postgresql://postgres:fakepass@db.otherref.supabase.co:5432/postgres",
        true,
        "prodref"
      ).status
    ).toBe(1);
  });
});
