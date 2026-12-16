/**
 * Prod image-upload incident (2026-12-16): Settings → Storage showed
 * the STAGING bucket (stackmate-private-assets) in production because
 * the displayed name came from a hardcoded constant / env default,
 * while the prod Worker is bound to stackmate-prod-private-assets.
 * The name must come from per-environment config
 * (wrangler vars.R2_BUCKET_NAME == that env's bucket_name).
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadStorageSettings } from "../src/platform/storage/settings.ts";

const WRANGLER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../wrangler.jsonc",
);

function parseJsonc(raw: string): Record<string, any> {
  let stripped = "";
  let inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (inStr) {
      stripped += c;
      if (c === "\\") stripped += raw[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; stripped += c; continue; }
    if (c === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      stripped += "\n";
      continue;
    }
    stripped += c;
  }
  return JSON.parse(stripped.replace(/,\s*([}\]])/g, "$1"));
}

describe("storage bucket name is per-environment config", () => {
  it("wrangler vars.R2_BUCKET_NAME equals each env's bound bucket_name", async () => {
    const config = parseJsonc(await readFile(WRANGLER, "utf8"));
    assert.equal(
      config.vars.R2_BUCKET_NAME,
      config.r2_buckets[0].bucket_name,
      "production R2_BUCKET_NAME must equal the bound prod bucket",
    );
    assert.notEqual(
      config.vars.R2_BUCKET_NAME,
      "stackmate-private-assets",
      "production must never report the staging bucket",
    );
    const staging = config.env.staging;
    assert.equal(
      staging.vars.R2_BUCKET_NAME,
      staging.r2_buckets[0].bucket_name,
      "staging R2_BUCKET_NAME must equal the bound staging bucket",
    );
  });

  it("storage settings view reports the configured bucket name", async () => {
    const row = {
      id: "default",
      driver: "r2",
      localPath: null,
      updatedAt: new Date(0),
    };
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [row] }),
        }),
      }),
    };
    const view = await loadStorageSettings(
      fakeDb as never,
      "stackmate-prod-private-assets",
    );
    assert.equal(view?.r2_bucket, "stackmate-prod-private-assets");
  });
});
