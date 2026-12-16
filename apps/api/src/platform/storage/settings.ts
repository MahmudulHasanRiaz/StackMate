/**
 * Storage settings (PLAN §31 / ADR-0011) — the singleton row behind
 * Settings → Storage.
 *
 * Lives at platform level (not in a feature module) because the driver
 * resolver (./driver.ts) needs it without creating a module cycle:
 * driver.ts → settings.ts, media/service.ts → settings.ts + driver.ts.
 *
 * Storage: a singleton `storage_settings` row (id "default"), migration
 * 0012. `driver` is `r2` (default — the only driver on Workers) or
 * `local` (Docker/VPS filesystem root). `local_path` is the root
 * directory for the Local driver; empty means the default
 * (`./data/media`, or `STORAGE_LOCAL_PATH` when set).
 */
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { storageSettings } from "../../../../../db/schema/media.ts";
import * as schema from "../../../../../db/schema/index.ts";
import { AppError } from "../../shared/errors.ts";
import { R2_BUCKET_NAME } from "./r2.ts";

export type StorageSettingsDb = NodePgDatabase<typeof schema>;

export const STORAGE_SETTINGS_ID = "default";

export type StorageDriverName = "r2" | "local";

export interface StorageSettingsView {
  driver: StorageDriverName;
  local_path: string | null;
  /**
   * Name of the bound R2 bucket for THIS environment
   * (env.R2_BUCKET_NAME, set in wrangler vars to equal the env's
   * r2_buckets bucket_name). Shown read-only on Settings → Storage
   * so the admin can see where files actually live.
   */
  r2_bucket: string;
  updated_at: string;
}

export const DEFAULT_STORAGE_SETTINGS: StorageSettingsView = {
  driver: "r2",
  local_path: null,
  r2_bucket: R2_BUCKET_NAME,
  updated_at: new Date(0).toISOString(),
};

function viewOf(
  row: typeof storageSettings.$inferSelect,
  r2BucketName: string = R2_BUCKET_NAME,
): StorageSettingsView {
  return {
    driver: row.driver === "local" ? "local" : "r2",
    local_path: row.localPath,
    r2_bucket: r2BucketName,
    updated_at: row.updatedAt.toISOString(),
  };
}

export async function loadStorageSettings(
  db: StorageSettingsDb,
  r2BucketName: string = R2_BUCKET_NAME,
): Promise<StorageSettingsView | null> {
  const rows = await db
    .select()
    .from(storageSettings)
    .where(eq(storageSettings.id, STORAGE_SETTINGS_ID))
    .limit(1);
  const row = rows[0];
  return row ? viewOf(row, r2BucketName) : null;
}

export interface SaveStorageSettingsInput {
  driver?: StorageDriverName;
  /** Null clears the stored path (falls back to env/default). */
  local_path?: string | null;
}

export function validateStorageSettingsInput(input: SaveStorageSettingsInput): void {
  if (input.driver !== undefined && input.driver !== "r2" && input.driver !== "local") {
    throw new AppError("VALIDATION_ERROR", "driver must be 'r2' or 'local'.", 422);
  }
  if (input.local_path !== undefined && input.local_path !== null) {
    const p = input.local_path.trim();
    // Empty ≡ absent: the driver falls back to the default root
    // (and to STORAGE_LOCAL_PATH) for a blank value.
    if (p.length === 0) return;
    if (p.length > 500) {
      throw new AppError(
        "VALIDATION_ERROR",
        "local_path must be at most 500 characters.",
        422,
      );
    }
    // M-5: local_path is the Local driver's filesystem ROOT — an
    // absolute path here is an arbitrary-directory write primitive
    // reachable from the admin panel. Only RELATIVE paths are
    // accepted (resolved under the process working directory, like
    // the default "./data/media"). Absolute host paths are OPERATOR
    // config, not admin-panel input: set STORAGE_LOCAL_PATH in the
    // deployment environment instead.
    if (
      p.startsWith("/") ||
      p.startsWith("\\") ||
      /^[A-Za-z]:/.test(p) ||
      p.includes("\\") ||
      p.includes("..") ||
      p.includes("\0") ||
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(p)
    ) {
      throw new AppError(
        "VALIDATION_ERROR",
        "local_path must be a relative path under the working directory (e.g. 'data/media') — no absolute paths, '..', backslashes, or drive letters. Absolute host paths are set with STORAGE_LOCAL_PATH in the deployment environment.",
        422,
      );
    }
  }
}

/** Upsert the singleton row. Only the fields present in `input` change. */
export async function saveStorageSettings(
  db: StorageSettingsDb,
  input: SaveStorageSettingsInput,
  r2BucketName: string = R2_BUCKET_NAME,
): Promise<StorageSettingsView> {
  validateStorageSettingsInput(input);
  const existing = await loadStorageSettings(db, r2BucketName);
  const next = {
    driver: input.driver ?? existing?.driver ?? "r2",
    localPath:
      input.local_path === undefined
        ? existing?.local_path ?? null
        : input.local_path === null
          ? null
          : input.local_path.trim(),
    updatedAt: new Date(),
  };
  if (existing) {
    await db
      .update(storageSettings)
      .set(next)
      .where(eq(storageSettings.id, STORAGE_SETTINGS_ID));
  } else {
    await db.insert(storageSettings).values({ id: STORAGE_SETTINGS_ID, ...next });
  }
  const saved = await loadStorageSettings(db, r2BucketName);
  if (!saved) {
    throw new AppError("INTERNAL_ERROR", "Storage settings could not be saved.", 500);
  }
  return saved;
}
