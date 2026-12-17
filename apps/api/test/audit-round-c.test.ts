/**
 * Audit fix Round C — unit tests (in-memory, no Postgres, no network).
 * Covers: backup DDL allowlist + row_count validation, SMTP form
 * validation, refundable ceiling after partial refund, P&L monthly
 * trend aggregation + own-share inputs, expense category scoped
 * uniqueness, production config guard fixtures.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPER_ACTOR } from "./customer-order-helpers.ts";
import { StackMateDataStore } from "../src/platform/db/store.ts";
import { validateManifestDdl, type BackupManifest } from "../src/modules/backups/dump.ts";
import { validateSmtpSettings } from "../src/modules/auth-config/service.ts";
import { computeRefundableMinor } from "../src/modules/customers/service.ts";
import { computeProfitLoss } from "../src/modules/analytics/pnl.ts";
import { createExpense, createExpenseCategory } from "../src/modules/expenses/service.ts";

function manifest(overrides: Record<string, unknown> = {}): BackupManifest {
  return {
    type: "manifest",
    format: "stackmate-backup",
    version: 1,
    created_at: new Date().toISOString(),
    schema_version: null,
    migrations: [],
    extensions: ["pg_trgm"],
    sequences: [],
    tables: [
      {
        name: "customers",
        row_count: 0,
        columns: [
          { name: "id", udt: "uuid", type: "uuid", not_null: true, default: "gen_random_uuid()", identity: false },
          { name: "email", udt: "text", type: "text", not_null: false, default: null, identity: false },
        ],
        constraints: [
          { name: "customers_pkey", kind: "p", definition: "PRIMARY KEY (id)" },
        ],
        indexes: [
          {
            name: "uq_customers_email_lower",
            definition: "CREATE UNIQUE INDEX uq_customers_email_lower ON public.customers USING btree (lower(email))",
          },
        ],
      },
    ],
    ...overrides,
  } as BackupManifest;
}

describe("Round C backup DDL allowlist", () => {
  it("accepts a well-formed manifest", () => {
    validateManifestDdl(manifest());
  });
  it("rejects arbitrary extension, type, default, index and trigger DDL", () => {
    assert.throws(() => validateManifestDdl(manifest({ extensions: ["plpython3u"] })), /DDL|extension/i);
    const badType = manifest();
    (badType.tables[0]!.columns[0] as { udt: string }).udt = "evil_type";
    assert.throws(() => validateManifestDdl(badType));
    const badDefault = manifest();
    badDefault.tables[0]!.columns[0]!.default = "(SELECT pg_sleep(10))";
    assert.throws(() => validateManifestDdl(badDefault));
    const badIndex = manifest();
    badIndex.tables[0]!.indexes = [
      { name: "x", definition: "CREATE INDEX x ON public.customers USING btree (id); DROP TABLE customers" },
    ];
    assert.throws(() => validateManifestDdl(badIndex));
    assert.throws(
      () =>
        validateManifestDdl(
          manifest({
            triggers: [
              { name: "trg_evil", table: "customers", definition: "CREATE TRIGGER trg_evil BEFORE DELETE ON customers FOR EACH ROW EXECUTE FUNCTION evil()" },
            ],
          }),
        ),
    );
  });
  it("rejects negative row_count", () => {
    const m = manifest();
    m.tables[0]!.row_count = -1;
    assert.throws(() => validateManifestDdl(m));
  });
});

describe("Round C SMTP validation (shared save/test)", () => {
  const base = {
    host: "smtp.example.com", port: 587, username: "u@example.com",
    password: "", tls_mode: "starttls", from_address: "noreply@example.com",
    from_name: "StackMate", enabled: true,
  };
  it("accepts valid form values and normalizes", () => {
    const v = validateSmtpSettings({ ...base, host: " smtp.example.com " });
    assert.equal(v.host, "smtp.example.com");
  });
  it("rejects port 25, bad port, missing host/from, bad email, long password", () => {
    assert.throws(() => validateSmtpSettings({ ...base, port: 25 }), /Port 25/);
    assert.throws(() => validateSmtpSettings({ ...base, port: Number.NaN }));
    assert.throws(() => validateSmtpSettings({ ...base, host: "" }), /host is required/);
    assert.throws(() => validateSmtpSettings({ ...base, from_address: "nope" }), /valid email/);
    assert.throws(() => validateSmtpSettings({ ...base, password: "x".repeat(513) }), /512/);
  });
});

describe("Round C refundable ceiling", () => {
  it("partial refund already recorded lowers the ceiling below paid", () => {
    const store = new StackMateDataStore();
    const state = store.state as unknown as Record<string, unknown[]>;
    state.customers = [{ id: "c1", credit_balance_minor: 0, credit_balances: {} }];
    state.orders = [{ id: "o1", customer_id: "c1", currency_code: "BDT", total_minor: 100_000 }];
    state.order_installments = [];
    state.payment_transactions = [
      { id: "t1", order_id: "o1", status: "partially_refunded", amount_minor: 100_000, created_at: "2026-01-01T00:00:00Z" },
    ];
    state.payment_refunds = [
      { id: "r1", payment_transaction_id: "t1", status: "succeeded", amount_minor: 30_000 },
    ];
    assert.equal(
      computeRefundableMinor(store.state, { id: "o1", customer_id: "c1", currency_code: "BDT" }),
      70_000,
    );
  });
  it("no refundable transaction means zero", () => {
    const store = new StackMateDataStore();
    assert.equal(
      computeRefundableMinor(store.state, { id: "nope", customer_id: "c1", currency_code: "BDT" }),
      0,
    );
  });
});

describe("Round C P&L trend + category scope", () => {
  it("multi-year all-time trend aggregates to months", async () => {
    const store = new StackMateDataStore();
    const cat = await createExpenseCategory(store, SUPER_ACTOR, { name: "Ops" }, "test:c");
    await createExpense(store, SUPER_ACTOR, { amountMinor: 1000, expenseDate: "2024-01-15", categoryId: cat.id }, "test:c");
    await createExpense(store, SUPER_ACTOR, { amountMinor: 2000, expenseDate: "2026-06-15", categoryId: cat.id }, "test:c");
    const result = computeProfitLoss(store.state, { range: null, productId: null, timeZone: "Asia/Dhaka" });
    assert.equal(result.trendGranularity, "month");
    assert.ok(result.trend.length <= 31);
    assert.equal(result.trend.reduce((s, p) => s + p.expensesMinor, 0), 3000);
    assert.equal(result.byCategory[0]!.ownTotalMinor, 3000);
    assert.equal(result.byCategory[0]!.depth, 0);
  });
  it("same category name allowed under different parents, rejected under same parent (case-insensitive)", async () => {
    const store = new StackMateDataStore();
    const a = await createExpenseCategory(store, SUPER_ACTOR, { name: "A" }, "test:c");
    const b = await createExpenseCategory(store, SUPER_ACTOR, { name: "B" }, "test:c");
    await createExpenseCategory(store, SUPER_ACTOR, { name: "Travel", parent_id: a.id }, "test:c");
    await createExpenseCategory(store, SUPER_ACTOR, { name: "travel", parent_id: b.id }, "test:c");
    await assert.rejects(
      createExpenseCategory(store, SUPER_ACTOR, { name: "TRAVEL", parent_id: a.id }, "test:c"),
      /already exists/,
    );
  });
});

describe("Round C production config guard", () => {
  function runGuard(config: unknown, env: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), "sm-guard-"));
    const file = join(dir, "wrangler.jsonc");
    writeFileSync(file, JSON.stringify(config));
    try {
      const repoRoot = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
      const out = execFileSync("node", [join(repoRoot, "scripts/check-production-config.mjs"), file], {
        cwd: repoRoot,
        env: { ...process.env, ...env },
        encoding: "utf8",
      });
      return { ok: true, out };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  }
  // Any domain passes: guard checks shape/consistency only
  // (Boss 2026-12-09, no hardcoded domain). URL vars derive from
  // CANONICAL_HOST, so the fixture does not set them at all.
  const valid = {
    keep_vars: true,
    vars: {
      CANONICAL_HOST: "app.example.com",
      REDIRECT_HOSTS: "short.example.com",
      R2_BUCKET_NAME: "prod-bucket",
    },
    routes: [] as unknown[],
    triggers: { crons: ["*/5 * * * *"] },
    env: { staging: { routes: [] as unknown[], triggers: { crons: ["0 * * * *"] } } },
    hyperdrive: [{ binding: "HYPERDRIVE_NO_CACHE", id: "abc123" }],
    r2_buckets: [{ binding: "R2_BUCKET", bucket_name: "prod-bucket", preview_bucket_name: "prod-preview" }],
    assets: { directory: "../../apps/admin/dist", binding: "ASSETS", not_found_handling: "single-page-application" },
  };
  it("passes a fully provisioned fixture", () => {
    const r = runGuard(valid, { STACKMATE_API_URL: "https://app.example.com", BACKUP_R2_BUCKET: "prod-bucket" });
    assert.equal(r.ok, true, r.out);
  });
  it("blocks R2_BUCKET_NAME disagreeing with the bound bucket", () => {
    const bad = structuredClone(valid) as typeof valid & { vars: Record<string, string> };
    bad.vars.R2_BUCKET_NAME = "stackmate-private-assets";
    const r = runGuard(bad, { STACKMATE_API_URL: "https://app.example.com", BACKUP_R2_BUCKET: "prod-bucket" });
    assert.equal(r.ok, false);
    assert.match(r.out, /R2_BUCKET_NAME/);
  });
  it("blocks placeholders, cached binding, staging bucket", () => {
    const bad = structuredClone(valid) as typeof valid & { hyperdrive: unknown[]; vars: Record<string, string> };
    bad.vars.CANONICAL_HOST = "REPLACE_WITH_CANONICAL_HOST";
    bad.hyperdrive.push({ binding: "HYPERDRIVE_CACHED", id: "x" });
    const r = runGuard(bad, { STACKMATE_API_URL: "https://app.example.com", BACKUP_R2_BUCKET: "stackmate-private-assets" });
    assert.equal(r.ok, false);
    assert.match(r.out, /REPLACE_WITH|HYPERDRIVE_CACHED|staging/i);
  });
  it("blocks missing or nested keep_vars (dashboard secrets wiped on deploy)", () => {
    const missing = structuredClone(valid) as Omit<typeof valid, "keep_vars"> & { keep_vars: boolean | undefined };
    missing.keep_vars = undefined;
    const r1 = runGuard(missing, { STACKMATE_API_URL: "https://app.example.com", BACKUP_R2_BUCKET: "prod-bucket" });
    assert.equal(r1.ok, false);
    assert.match(r1.out, /keep_vars must be true/);
    const nested = structuredClone(valid) as typeof valid & { env: { staging: Record<string, unknown> } };
    nested.env.staging.keep_vars = true;
    const r2 = runGuard(nested, { STACKMATE_API_URL: "https://app.example.com", BACKUP_R2_BUCKET: "prod-bucket" });
    assert.equal(r2.ok, false);
    assert.match(r2.out, /top-level only/);
  });
  it("blocks staging inheriting the every-minute cron (shared Hyperdrive quota)", () => {
    const bad = structuredClone(valid) as typeof valid & { env: { staging: Record<string, unknown> } };
    bad.env.staging.triggers = { crons: ["* * * * *"] };
    const r = runGuard(bad, { STACKMATE_API_URL: "https://app.example.com", BACKUP_R2_BUCKET: "prod-bucket" });
    assert.equal(r.ok, false);
    assert.match(r.out, /triggers\.crons/);
  });
  it("blocks inconsistent domain config (any domain, shape only)", () => {
    const bad = structuredClone(valid) as typeof valid & { vars: Record<string, string> };
    bad.vars.REDIRECT_HOSTS = "app.example.com";
    bad.vars.TRUSTED_ORIGINS = "https://short.example.com";
    const r = runGuard(bad, { STACKMATE_API_URL: "https://other.example.com", BACKUP_R2_BUCKET: "prod-bucket" });
    assert.equal(r.ok, false);
    assert.match(r.out, /REDIRECT_HOSTS|TRUSTED_ORIGINS|STACKMATE_API_URL/);
  });
});
