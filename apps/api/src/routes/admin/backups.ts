/**
 * Admin backup routes (migration 0029) — Settings → Backups.
 *
 * Every endpoint requires backups.manage (super_admin + admin only):
 * backups contain the full database. Downloads are authorized per
 * request and streamed from the private R2 bucket — never a public
 * URL. Restore (stored backup or uploaded file) requires the typed
 * confirmation "RESTORE" in the request, snapshots the current DB
 * first (pre_restore), then clean-rewrites in one transaction.
 * Every action is audit-logged (direct SQL insert, because a restore
 * rewrites audit_logs itself — the per-request store state must not
 * be diff-synced over the restored data).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../../types/context.ts";
import type { R2BucketBinding } from "../../env.ts";
import { AppError } from "../../shared/errors.ts";
import {
  jsonResponse,
  readCappedMultipartFormData,
  assertBodyFields,
  readJsonBodyLenient,
} from "../../shared/http.ts";
import {
  assertStaffPermissionAudited,
  type StaffPrincipal,
} from "../../modules/identity/service.ts";
import {
  createBackup,
  deleteBackup,
  downloadBackup,
  listBackups,
  loadBackupEncryptionPassword,
  loadBackupSettings,
  restoreFromBytes,
  restoreFromStoredBackup,
  saveBackupSettings,
  MAX_RESTORE_UPLOAD_BYTES,
  type BackupDb,
} from "../../modules/backups/service.ts";

function encryptionOf(c: Context<AppEnv>): { key: string; keyVersion: string } {
  return {
    key: c.var.env.ENCRYPTION_KEY_V1,
    keyVersion: c.var.env.ACTIVE_ENCRYPTION_KEY_VERSION,
  };
}

function requirePrincipal(c: Context<AppEnv>): StaffPrincipal {
  const principal = c.var.principal;
  if (!principal) {
    throw new AppError(
      "UNAUTHORIZED",
      "Valid staff authentication session required.",
      401
    );
  }
  return principal;
}

function requireBackupDb(c: Context<AppEnv>): BackupDb {
  const maybeDrizzle = c.var.store as unknown as { drizzleDb?: unknown };
  if (!maybeDrizzle.drizzleDb) {
    throw new AppError("STORE_UNAVAILABLE", "Backups require a database.", 503);
  }
  return maybeDrizzle.drizzleDb as BackupDb;
}

function requireBucket(c: Context<AppEnv>): R2BucketBinding {
  const env = c.var.env;
  if (env.R2_BUCKET) return env.R2_BUCKET;
  if (env.APP_ENV === "staging" || env.APP_ENV === "production") {
    // Fail closed: a backup must never land in an in-memory bucket
    // that vanishes with the isolate.
    throw new AppError(
      "STORE_UNAVAILABLE",
      "Backup storage (R2 bucket) is not configured.",
      503
    );
  }
  return c.var.store.r2Bucket;
}

async function auditBackupAction(
  db: BackupDb,
  principal: StaffPrincipal,
  requestId: string,
  action: string,
  resourceId: string,
  changes: Record<string, unknown>
): Promise<void> {
  try {
    // actor_user_id FK-references users; after a restore the actor may
    // not exist in the restored DB — keep the audit row, null the FK,
    // and carry the actor identity in changes.
    const rows = await db.execute(
      sql`SELECT count(*)::int AS n FROM "users" WHERE id::text = ${principal.user.id}`
    );
    const actorExists = ((rows.rows?.[0] as { n: number })?.n ?? 0) > 0;
    await db.execute(
      sql`INSERT INTO "audit_logs"
            (id, actor_type, actor_user_id, action, resource_type,
             resource_id, outcome, request_id, changes)
          VALUES (${randomUUID()}::uuid, 'staff',
                  ${actorExists ? principal.user.id : null},
                  ${action}, 'backup', ${resourceId}, 'success',
                  ${requestId},
                  ${JSON.stringify({ ...changes, actor_email: principal.user.email })}::jsonb)
          ON CONFLICT (id) DO NOTHING`
    );
  } catch {
    // Audit must never mask the action result (same pattern as other
    // settings routes); the action itself already succeeded/failed.
  }
}

function requireRestoreConfirmation(confirm: unknown): void {
  if (confirm !== "RESTORE") {
    throw new AppError(
      "VALIDATION_ERROR",
      'Restore requires typing RESTORE to confirm. The current database will be wiped and rewritten from the backup.',
      422
    );
  }
}

export function registerAdminBackupsRoutes(app: Hono<AppEnv>): void {
  app.get("/api/v1/admin/backups", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const db = requireBackupDb(c);
    const [settings, backups] = await Promise.all([
      loadBackupSettings(db),
      listBackups(db),
    ]);
    const completed = backups.filter((b) => b.status === "completed");
    return jsonResponse(c, {
      settings,
      backups,
      summary: {
        total: backups.length,
        completed: completed.length,
        failed: backups.filter((b) => b.status === "failed").length,
        total_size_bytes: completed.reduce(
          (sum, b) => sum + (b.size_bytes ?? 0),
          0
        ),
        last_successful_at: completed[0]?.completed_at ?? null,
      },
    });
  });

  app.post("/api/v1/admin/backups", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const db = requireBackupDb(c);
    const backup = await createBackup(db, requireBucket(c), {
      trigger: "manual",
      createdBy: principal.user.id,
      encryptionPassword: await loadBackupEncryptionPassword(
        db,
        encryptionOf(c)
      ),
    });
    await auditBackupAction(db, principal, c.var.requestId, "backup.created", backup.id, {
      trigger: "manual",
      size_bytes: backup.size_bytes,
      row_count: backup.row_count,
    });
    return jsonResponse(c, backup, 201);
  });

  app.put("/api/v1/admin/backups/settings", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const body = assertBodyFields(await readJsonBodyLenient(c), {
      enabled: "boolean", schedule_mode: "string", interval_minutes: "number",
      frequency: "string", time_of_day: "string", weekday: "number",
      retention_max_count: "number", encryption_enabled: "boolean",
      encryption_password: "string|null",
    });
    const db = requireBackupDb(c);
    const settings = await saveBackupSettings(db, body, principal.user.id, encryptionOf(c));
    await auditBackupAction(
      db,
      principal,
      c.var.requestId,
      "backup.settings.updated",
      "backup-settings",
      { ...body, encryption_password: body.encryption_password ? "[set]" : undefined }
    );
    return jsonResponse(c, settings);
  });

  app.get("/api/v1/admin/backups/:backupId/download", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const db = requireBackupDb(c);
    const backupId = c.req.param("backupId");
    const { body, filename, size } = await downloadBackup(
      db,
      requireBucket(c),
      backupId
    );
    await auditBackupAction(
      db,
      principal,
      c.var.requestId,
      "backup.downloaded",
      backupId,
      { filename, size_bytes: size }
    );
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/x-ndjson",
        "Content-Length": String(size),
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "private, no-store",
      },
    });
  });

  app.delete("/api/v1/admin/backups/:backupId", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const db = requireBackupDb(c);
    const backupId = c.req.param("backupId");
    const deleted = await deleteBackup(db, requireBucket(c), backupId);
    await auditBackupAction(
      db,
      principal,
      c.var.requestId,
      "backup.deleted",
      backupId,
      {}
    );
    return jsonResponse(c, deleted);
  });

  app.post("/api/v1/admin/backups/:backupId/restore", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const body = assertBodyFields(await readJsonBodyLenient(c), {
      confirm: "string", password: "string|null",
    }) as { confirm?: unknown; password?: unknown };
    requireRestoreConfirmation(body.confirm);
    const db = requireBackupDb(c);
    const backupId = c.req.param("backupId");
    const outcome = await restoreFromStoredBackup(
      db,
      requireBucket(c),
      backupId,
      principal.user.id,
      {
        password: typeof body.password === "string" ? body.password : null,
        encryption: encryptionOf(c),
      }
    );
    await auditBackupAction(
      db,
      principal,
      c.var.requestId,
      "backup.restored",
      backupId,
      { ...outcome }
    );
    return jsonResponse(c, outcome);
  });

  // Restore from an uploaded backup file — the hosting-migration
  // path: fresh installation, empty/new database, no stored backups.
  // Registered after /:backupId/restore; Hono matches the literal
  // "restore" segment distinctly from the :backupId param routes
  // above because the path shapes differ (/restore/upload).
  app.post("/api/v1/admin/backups/restore/upload", async (c) => {
    const principal = requirePrincipal(c);
    await assertStaffPermissionAudited(
      c.var.store,
      principal,
      "backups.manage",
      c.var.requestId
    );
    const form = await readCappedMultipartFormData(
      c,
      MAX_RESTORE_UPLOAD_BYTES
    );
    requireRestoreConfirmation(form.get("confirm"));
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new AppError(
        "VALIDATION_ERROR",
        "A backup file upload is required (form field 'file').",
        422
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const db = requireBackupDb(c);
    const passwordField = form.get("password");
    const outcome = await restoreFromBytes(db, requireBucket(c), bytes, {
      source: "upload",
      actorUserId: principal.user.id,
      password: typeof passwordField === "string" ? passwordField : null,
      encryption: encryptionOf(c),
    });
    await auditBackupAction(
      db,
      principal,
      c.var.requestId,
      "backup.restored",
      outcome.pre_restore_backup_id,
      { ...outcome, uploaded_filename: file.name }
    );
    return jsonResponse(c, outcome);
  });
}
