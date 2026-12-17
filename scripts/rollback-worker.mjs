#!/usr/bin/env node
// Roll one environment back to an exact previous Worker version.
// Usage: node scripts/rollback-worker.mjs --env staging|production
//          --version-id <uuid> --confirm staging|production
// Creates a new deployment at 100% for that version. Database
// migrations are NOT rolled back (expand-contract: previous code
// stays compatible; corrective forward migration if needed).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { rollbackArgs } from "./release-lib.mjs";

const ROOT = process.cwd();
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const environment = arg("--env");
const versionId = arg("--version-id");
const confirm = arg("--confirm");
if (confirm !== environment) {
  console.error(
    `Refusing: --confirm must exactly match --env (${environment}).`,
  );
  process.exit(1);
}
let args;
try {
  args = rollbackArgs({
    environment,
    versionId,
    configPath: path.join(ROOT, "apps/api/wrangler.jsonc"),
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
console.log(`$ pnpm ${args.join(" ")}`);
const result = spawnSync("pnpm", args, { cwd: ROOT, stdio: "inherit" });
process.exit(result.status ?? 1);
