/**
 * Backups — database backup & restore (Settings area).
 *
 * Route (registered in router.tsx, under the Settings shell):
 *   /settings/backups
 *
 * Endpoints (all `backups.manage`, cookie auth):
 *   GET    /api/v1/admin/backups               settings + list + summary
 *   POST   /api/v1/admin/backups               create manual backup (sync)
 *   GET    /api/v1/admin/backups/:id/download  .ndjson file download
 *   DELETE /api/v1/admin/backups/:id
 *   PUT    /api/v1/admin/backups/settings      schedule + retention + encryption
 *   POST   /api/v1/admin/backups/restore/upload  multipart file + confirm + password?
 *   POST   /api/v1/admin/backups/:id/restore   { confirm: "RESTORE", password? }
 *
 * Create/restore run synchronously and can take a while on a large
 * database, so they use fetch directly instead of apiRequest — the
 * shared client's 30s bound would abort a healthy long backup or
 * restore mid-flight. The envelope/error parsing mirrors apiRequest.
 * Restore wipes and rewrites the whole database; the server takes an
 * automatic pre-restore snapshot first, which is the recovery path
 * if a restore fails. All sessions are invalidated by a restore,
 * so everyone signs in again afterwards. Secrets are never in a
 * backup — see the checklist card at the bottom of the page.
 */
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DatabaseBackup, Download, KeyRound, Lock, Plus, RotateCcw, Trash2, Upload } from "lucide-react";
import { apiRequest } from "../lib/api-client";
import { DetailFacts, PageHeader, useAdminMutation } from "../lib/section-kit";
import {
  Alert,
  Button,
  Card,
  DateTimeCell,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Select,
  StatusBadge,
  Switch,
  TableSkeleton,
  useConfirm,
} from "../components/primitives";

const BACKUPS_QUERY_KEY = ["admin", "backups"] as const;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface BackupRecord {
  id: string;
  status: "running" | "completed" | "failed";
  trigger: "manual" | "scheduled" | "pre_restore" | "pre_deploy";
  encrypted: boolean;
  file_count: number | null;
  created_by: string | null;
  object_key: string | null;
  size_bytes: number | null;
  checksum_sha256: string | null;
  table_count: number | null;
  row_count: number | null;
  error: string | null;
  started_at: string;
  completed_at: string | null;
  created_at: string;
}

type ScheduleMode = "interval" | "daily" | "weekly";
type IntervalUnit = "minutes" | "hours" | "days";

const INTERVAL_UNIT_MINUTES: Record<IntervalUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
};
const MIN_INTERVAL_MINUTES = 5;

interface BackupSettings {
  enabled: boolean;
  schedule_mode: ScheduleMode;
  interval_minutes: number;
  time_of_day: string;
  weekday: number;
  timezone: string;
  retention_max_count: number;
  retention_max_age_days: number | null;
  encryption_enabled: boolean;
  encryption_password_set: boolean;
  last_scheduled_run_at: string | null;
  next_run_at: string | null;
  updated_at: string | null;
}

interface BackupsPayload {
  settings: BackupSettings;
  backups: BackupRecord[];
  summary: {
    total: number;
    completed: number;
    failed: number;
    total_size_bytes: number;
    last_successful_at: string | null;
  };
}

interface RestoreResult {
  restored_at: string;
  tables: number;
  rows: number;
  pre_restore_backup_id: string | null;
  source: "upload" | "stored";
}

type RestoreTarget =
  | { kind: "stored"; backup: BackupRecord }
  | { kind: "upload"; file: File };

function formatSize(bytes: number | null): string {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = units[0]!;
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i]!;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${unit}`;
}

function triggerLabel(trigger: BackupRecord["trigger"]): string {
  if (trigger === "pre_restore") return "Pre-restore";
  if (trigger === "pre_deploy") return "Pre-deploy";
  return trigger === "scheduled" ? "Scheduled" : "Manual";
}

/** Split stored minutes into the largest unit that divides evenly
 *  (360 → 6 hours, 90 → 90 minutes) for the interval inputs. */
function splitInterval(minutes: number): { value: string; unit: IntervalUnit } {
  if (minutes > 0 && minutes % INTERVAL_UNIT_MINUTES.days === 0) {
    return { value: String(minutes / INTERVAL_UNIT_MINUTES.days), unit: "days" };
  }
  if (minutes > 0 && minutes % INTERVAL_UNIT_MINUTES.hours === 0) {
    return { value: String(minutes / INTERVAL_UNIT_MINUTES.hours), unit: "hours" };
  }
  return { value: String(minutes), unit: "minutes" };
}

function intervalSummary(minutes: number): string {
  const { value, unit } = splitInterval(minutes);
  return `every ${value} ${Number(value) === 1 ? unit.slice(0, -1) : unit}`;
}

/** Envelope fetch without apiRequest's 30s bound — see the file header. */
async function fetchEnvelope<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, credentials: "include" });
  const json = (await res.json().catch(() => null)) as
    | { data?: T; error?: { message?: string } }
    | null;
  if (!res.ok || !json || json.error) {
    throw new Error(json?.error?.message ?? `Request failed with status ${res.status}`);
  }
  return json.data as T;
}

export function BackupsSection() {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
  const [restoreConfirmText, setRestoreConfirmText] = useState("");
  const [restorePassword, setRestorePassword] = useState("");
  const [restoreResult, setRestoreResult] = useState<RestoreResult | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);

  const query = useQuery({
    queryKey: BACKUPS_QUERY_KEY,
    queryFn: () => apiRequest<BackupsPayload>("/api/v1/admin/backups"),
  });

  const createBackup = useAdminMutation<BackupRecord, void>({
    mutationFn: () =>
      fetchEnvelope<BackupRecord>("/api/v1/admin/backups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    invalidateKeys: [BACKUPS_QUERY_KEY],
    successTitle: "Backup created",
    successMessage: "The new backup is in the list below.",
  });

  const deleteBackup = useAdminMutation<{ deleted: boolean; id: string }, string>({
    mutationFn: (id) =>
      apiRequest<{ deleted: boolean; id: string }>(`/api/v1/admin/backups/${id}`, {
        method: "DELETE",
      }),
    invalidateKeys: [BACKUPS_QUERY_KEY],
    successTitle: "Backup deleted",
  });

  const restore = useMutation<
    RestoreResult,
    Error,
    { target: RestoreTarget; password: string }
  >({
    mutationFn: ({ target, password }) => {
      if (target.kind === "upload") {
        const form = new FormData();
        form.append("file", target.file);
        form.append("confirm", "RESTORE");
        if (password) form.append("password", password);
        return fetchEnvelope<RestoreResult>("/api/v1/admin/backups/restore/upload", {
          method: "POST",
          body: form,
        });
      }
      return fetchEnvelope<RestoreResult>(
        `/api/v1/admin/backups/${target.backup.id}/restore`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
          confirm: "RESTORE",
          ...(password ? { password } : {}),
        }),
        },
      );
    },
    onSuccess: (result) => {
      setRestoreResult(result);
      setRestoreTarget(null);
      setRestoreConfirmText("");
      setRestorePassword("");
      setUploadFile(null);
      setFileInputKey((k) => k + 1);
      // The whole database was rewritten and all sessions are
      // invalidated — refetch the list and the session check (a 401
      // here drops to the sign-in screen instead of erroring).
      void queryClient.invalidateQueries({ queryKey: BACKUPS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ["admin", "me"] });
    },
    onError: () => {
      // A failed restore may still have created the pre-restore
      // snapshot — refresh the list so it shows up as the recovery path.
      void queryClient.invalidateQueries({ queryKey: BACKUPS_QUERY_KEY });
    },
  });

  async function handleDownload(backup: BackupRecord) {
    setDownloadError(null);
    setDownloadingId(backup.id);
    try {
      const res = await fetch(`/api/v1/admin/backups/${backup.id}/download`, {
        credentials: "include",
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        throw new Error(json?.error?.message ?? `Download failed with status ${res.status}`);
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const filename =
        /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disposition)?.[1]?.trim() ??
        `stackmate-backup-${backup.id}.ndjson`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : "Download failed.");
    } finally {
      setDownloadingId(null);
    }
  }

  async function askDelete(backup: BackupRecord) {
    const ok = await confirm({
      title: "Delete this backup?",
      body: "The backup file is deleted permanently and can no longer be restored from. This cannot be undone.",
      confirmLabel: "Delete backup",
      danger: true,
      warning: "Deleting a backup permanently removes that restore point.",
    });
    if (ok) deleteBackup.mutate(backup.id);
  }

  function openRestore(target: RestoreTarget) {
    setRestoreResult(null);
    restore.reset();
    setRestoreConfirmText("");
    setRestorePassword("");
    setRestoreTarget(target);
  }

  const data = query.data;
  const restoring = restore.isPending;

  return (
    <section aria-labelledby="backups-heading">
      <PageHeader headingId="backups-heading"
        breadcrumb={[{ label: "Settings" }, { label: "Backups" }]}
        title="Backups"
        help="Database backups — create one now, schedule automatic backups with retention, download a backup file, or restore the database from a stored or uploaded backup."
        action={
          <Button
            variant="primary"
            icon={Plus}
            loading={createBackup.isPending}
            disabled={!data || restoring}
            onClick={() => createBackup.mutate()}
          >
            {createBackup.isPending ? "Creating backup…" : "Create backup now"}
          </Button>
        }
      />

      {query.isPending ? (
        <TableSkeleton rows={6} />
      ) : query.isError || !data ? (
        <div className="sm-table-flat">
          <ErrorState
            message={
              query.error instanceof Error
                ? query.error.message
                : "Could not load backups."
            }
            onRetry={() => void query.refetch()}
          />
        </div>
      ) : (
        <>
          <DetailFacts
            facts={[
              {
                label: "Last successful backup",
                value: data.summary.last_successful_at ? (
                  <DateTimeCell value={data.summary.last_successful_at} />
                ) : (
                  "Never"
                ),
              },
              {
                label: "Total backups",
                value: (
                  <>
                    {data.summary.total}{" "}
                    <span className="sm-hint">
                      ({data.summary.completed} completed · {data.summary.failed} failed)
                    </span>
                  </>
                ),
              },
              {
                label: "Total size",
                value: formatSize(data.summary.total_size_bytes),
              },
              {
                label: "Next scheduled run",
                value: !data.settings.enabled ? (
                  "Automatic backups off"
                ) : data.settings.next_run_at ? (
                  <DateTimeCell value={data.settings.next_run_at} />
                ) : (
                  "—"
                ),
              },
            ]}
          />

          {restoreResult ? (
            <Alert variant="success" onDismiss={() => setRestoreResult(null)}>
              Restore complete — {restoreResult.tables} tables, {restoreResult.rows} rows
              restored
              {restoreResult.pre_restore_backup_id ? (
                <>
                  {" "}
                  (pre-restore snapshot{" "}
                  <span className="sm-mono">{restoreResult.pre_restore_backup_id}</span>)
                </>
              ) : null}
              . All sessions were invalidated by the restore, so everyone signs in again.
            </Alert>
          ) : null}
          {downloadError ? (
            <Alert variant="danger" onDismiss={() => setDownloadError(null)}>
              {downloadError}
            </Alert>
          ) : null}

          {/* Keyed by updated_at: a save (or another admin's change)
              remounts the form with the stored values, while local
              edits survive unrelated refetches. */}
          <BackupSettingsForm
            key={data.settings.updated_at ?? "initial"}
            initial={data.settings}
          />

          <Card title="Backups">
            {data.backups.length === 0 ? (
              <EmptyState
                icon={DatabaseBackup}
                title="No backups yet"
                body="Create the first backup now, or enable automatic backups above."
                actionLabel="Create backup now"
                onAction={() => createBackup.mutate()}
              />
            ) : (
              <div className="sm-table-wrap">
                <table className="sm-table">
                  <thead>
                    <tr>
                      <th>Created</th>
                      <th>Trigger</th>
                      <th>Status</th>
                      <th>Size</th>
                      <th>Tables / Rows / Files</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.backups.map((backup) => (
                      <tr key={backup.id}>
                        <td>
                          <DateTimeCell value={backup.created_at} />
                        </td>
                        <td>
                          {triggerLabel(backup.trigger)}
                          {backup.created_by ? (
                            <span className="sm-hint"> · {backup.created_by}</span>
                          ) : null}
                        </td>
                        <td>
                          <StatusBadge status={backup.status} />
                          {backup.encrypted ? (
                            <span
                              className="sm-badge sm-badge-info"
                              style={{ marginLeft: 6 }}
                              title="Encrypted — the backup password is needed to restore"
                            >
                              <Lock size={12} aria-hidden="true" />
                              Encrypted
                            </span>
                          ) : null}
                          {backup.status === "failed" && backup.error ? (
                            <div className="sm-hint">{backup.error}</div>
                          ) : null}
                        </td>
                        <td>{formatSize(backup.size_bytes)}</td>
                        <td>
                          {backup.table_count === null &&
                          backup.row_count === null &&
                          backup.file_count === null
                            ? "—"
                            : `${backup.table_count ?? "—"} / ${backup.row_count ?? "—"} / ${backup.file_count ?? "—"}`}
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                            {backup.status === "completed" ? (
                              <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  icon={Download}
                                  loading={downloadingId === backup.id}
                                  disabled={downloadingId !== null || restoring}
                                  onClick={() => void handleDownload(backup)}
                                >
                                  Download
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  icon={RotateCcw}
                                  disabled={restoring}
                                  onClick={() => openRestore({ kind: "stored", backup })}
                                >
                                  Restore
                                </Button>
                              </>
                            ) : null}
                            <Button
                              variant="danger-ghost"
                              size="sm"
                              icon={Trash2}
                              loading={
                                deleteBackup.isPending && deleteBackup.variables === backup.id
                              }
                              disabled={deleteBackup.isPending || restoring}
                              onClick={() => void askDelete(backup)}
                            >
                              Delete
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Restore from file">
            <Alert variant="danger">
              Restore wipes the current database and rewrites it fully from the backup, and
              invalidates all sessions — everyone signs in again. An automatic pre-restore
              snapshot is taken first — if the restore fails, that snapshot is the recovery
              path.
            </Alert>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 16,
                maxWidth: 640,
              }}
            >
              <Field
                label="Backup file"
                htmlFor="backup-restore-file"
                hint="A downloaded backup file (encrypted or plain) — e.g. after moving to new hosting. If it is encrypted, you will be asked for its password."
              >
                <Input
                  key={fileInputKey}
                  id="backup-restore-file"
                  name="backup_file"
                  type="file"
                  accept=".ndjson,.json,.enc,application/x-ndjson,application/json,application/octet-stream"
                  disabled={restoring}
                  onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                />
              </Field>
              {uploadFile ? (
                <span className="sm-hint">
                  {uploadFile.name} · {formatSize(uploadFile.size)}
                </span>
              ) : null}
              <div className="sm-form-actions" style={{ marginTop: 0 }}>
                <Button
                  variant="danger"
                  icon={Upload}
                  disabled={!uploadFile || restoring}
                  onClick={() => {
                    if (uploadFile) openRestore({ kind: "upload", file: uploadFile });
                  }}
                >
                  Restore from file
                </Button>
              </div>
            </div>
          </Card>

          <SecretsChecklistCard />
        </>
      )}

      <Dialog
        open={restoreTarget !== null}
        onClose={() => {
          if (!restoring) setRestoreTarget(null);
        }}
        title="Restore database?"
        className="sm-dialog-danger"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={restoring}
              onClick={() => setRestoreTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={restoring}
              disabled={
                restoreConfirmText !== "RESTORE" ||
                restoring ||
                (restoreTarget?.kind === "stored" &&
                  restoreTarget.backup.encrypted &&
                  restorePassword === "")
              }
              onClick={() => {
                if (restoreTarget) {
                  restore.mutate({ target: restoreTarget, password: restorePassword });
                }
              }}
            >
              {restoring ? "Restoring…" : "Restore database"}
            </Button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <Alert variant="danger">
            This wipes the current database and rewrites it fully from{" "}
            {restoreTarget?.kind === "upload" ? (
              <>
                the uploaded file <span className="sm-mono">{restoreTarget.file.name}</span>
              </>
            ) : restoreTarget ? (
              <>
                the backup from <DateTimeCell value={restoreTarget.backup.created_at} />
              </>
            ) : (
              "the backup"
            )}
            . All sessions are invalidated by the restore — everyone signs in again. An
            automatic pre-restore snapshot is taken first — if the restore fails, that
            snapshot is the recovery path.
          </Alert>
          {restore.isError ? (
            <Alert variant="danger">
              Restore failed: {restore.error.message} The pre-restore snapshot (if taken) is
              in the backups list.
            </Alert>
          ) : null}
          {restoring ? (
            <p className="sm-hint" role="status">
              Restoring — this can take a while on a large database. Do not close this tab.
            </p>
          ) : (
            <>
              <Field
                label="Backup password"
                htmlFor="backup-restore-password"
                hint={
                  restoreTarget?.kind === "stored" && restoreTarget.backup.encrypted
                    ? "This backup is encrypted — its password is required to restore it."
                    : "Only needed if the backup is encrypted."
                }
              >
                <Input
                  id="backup-restore-password"
                  name="restore_password"
                  type="password"
                  value={restorePassword}
                  onChange={(e) => setRestorePassword(e.target.value)}
                  autoComplete="off"
                />
              </Field>
              <Field label="Type RESTORE to confirm" htmlFor="backup-restore-confirm">
                <Input
                  id="backup-restore-confirm"
                  name="restore_confirm"
                  value={restoreConfirmText}
                  onChange={(e) => setRestoreConfirmText(e.target.value)}
                  placeholder="RESTORE"
                  autoComplete="off"
                />
              </Field>
            </>
          )}
        </div>
      </Dialog>
    </section>
  );
}

const SECRET_CHECKLIST = [
  "BETTER_AUTH_SECRET",
  "ENCRYPTION_KEY_V1",
  "LICENSE_VERIFIER_SECRET",
  "CHECKOUT_TOKEN_SECRET",
  "Database URL",
  "R2 credentials",
  "OAuth client secrets",
  "SMTP password",
  "Webhook / site credentials",
  "Signing keys",
  "Staff passwords / 2FA — must be reset",
];

function SecretsChecklistCard() {
  return (
    <Card title="Secrets are never included in backups">
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="sm-hint" style={{ margin: 0 }}>
          After restoring on new hosting, re-enter each of these before going live:
        </p>
        <ul
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "6px 20px",
            margin: 0,
            padding: 0,
            listStyle: "none",
          }}
        >
          {SECRET_CHECKLIST.map((item) => (
            <li
              key={item}
              style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14 }}
            >
              <KeyRound size={14} aria-hidden="true" style={{ flex: "none" }} />
              <span className={item === item.toUpperCase() ? "sm-mono" : undefined}>
                {item}
              </span>
            </li>
          ))}
        </ul>
        <p className="sm-hint" style={{ margin: 0 }}>
          All sessions are invalidated by a restore — everyone signs in again.
        </p>
      </div>
    </Card>
  );
}

function BackupSettingsForm({ initial }: { initial: BackupSettings }) {
  const initialInterval = splitInterval(initial.interval_minutes);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>(initial.schedule_mode);
  const [intervalValue, setIntervalValue] = useState(initialInterval.value);
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(initialInterval.unit);
  const [weekday, setWeekday] = useState(initial.weekday);
  const [timeOfDay, setTimeOfDay] = useState(initial.time_of_day);
  const [maxCount, setMaxCount] = useState(String(initial.retention_max_count));
  const [maxAgeDays, setMaxAgeDays] = useState(
    initial.retention_max_age_days === null ? "" : String(initial.retention_max_age_days),
  );
  const [encryptionEnabled, setEncryptionEnabled] = useState(initial.encryption_enabled);
  // Empty = keep the stored password; only a typed value is sent.
  const [encryptionPassword, setEncryptionPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const intervalMinutes = Number(intervalValue) * INTERVAL_UNIT_MINUTES[intervalUnit];
  // The interval inputs are hidden in daily/weekly mode; never send a
  // stale invalid value from them — keep the stored interval instead.
  const effectiveIntervalMinutes =
    scheduleMode === "interval" ||
    (Number.isInteger(intervalMinutes) && intervalMinutes >= MIN_INTERVAL_MINUTES)
      ? intervalMinutes
      : initial.interval_minutes;

  const changed =
    enabled !== initial.enabled ||
    scheduleMode !== initial.schedule_mode ||
    effectiveIntervalMinutes !== initial.interval_minutes ||
    weekday !== initial.weekday ||
    timeOfDay !== initial.time_of_day ||
    maxCount.trim() !== String(initial.retention_max_count) ||
    maxAgeDays.trim() !==
      (initial.retention_max_age_days === null ? "" : String(initial.retention_max_age_days)) ||
    encryptionEnabled !== initial.encryption_enabled ||
    (encryptionEnabled && encryptionPassword !== "");

  const save = useAdminMutation<BackupSettings, void>({
    mutationFn: () =>
      apiRequest<BackupSettings>("/api/v1/admin/backups/settings", {
        method: "PUT",
        body: JSON.stringify({
          enabled,
          schedule_mode: scheduleMode,
          interval_minutes: effectiveIntervalMinutes,
          time_of_day: timeOfDay,
          weekday,
          retention_max_count: Number(maxCount),
          retention_max_age_days: maxAgeDays.trim() === "" ? null : Number(maxAgeDays),
          encryption_enabled: encryptionEnabled,
          // Omitted keeps the existing password.
          ...(encryptionEnabled && encryptionPassword
            ? { encryption_password: encryptionPassword }
            : {}),
        }),
      }),
    invalidateKeys: [BACKUPS_QUERY_KEY],
    successTitle: "Backup settings saved",
  });

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (scheduleMode === "interval") {
      if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_INTERVAL_MINUTES) {
        setFormError(
          "Minimum interval is 5 minutes so backups don't hammer the database.",
        );
        return;
      }
    }
    if (scheduleMode !== "interval" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) {
      setFormError("Time must be in HH:MM (24-hour) format.");
      return;
    }
    const count = Number(maxCount);
    if (!Number.isInteger(count) || count < 1) {
      setFormError("Keep at most must be a whole number of at least 1.");
      return;
    }
    if (maxAgeDays.trim() !== "") {
      const age = Number(maxAgeDays);
      if (!Number.isInteger(age) || age < 1) {
        setFormError("Delete after must be a whole number of days, or empty for no age limit.");
        return;
      }
    }
    if (encryptionEnabled && !initial.encryption_password_set && encryptionPassword === "") {
      setFormError("Enter a backup password to turn encryption on.");
      return;
    }
    setFormError(null);
    save.mutate();
  }

  const intervalValid =
    Number.isInteger(intervalMinutes) && intervalMinutes >= MIN_INTERVAL_MINUTES;
  // Preview only: the server computes the real next run on save and
  // reports it as next_run_at (shown in the facts row above).
  const nextRunPreview =
    enabled && scheduleMode === "interval" && intervalValid
      ? new Date(Date.now() + intervalMinutes * 60_000).toISOString()
      : null;

  return (
    <Card title="Automatic backups">
      <form
        onSubmit={handleSubmit}
        style={{ display: "flex", flexDirection: "column", gap: 16 }}
      >
        {formError ? <Alert variant="danger">{formError}</Alert> : null}
        <Switch
          label="Enable automatic backups"
          id="backup-enabled"
          name="enabled"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <div className="sm-form-grid">
          <Field label="Schedule" htmlFor="backup-schedule-mode">
            <Select
              id="backup-schedule-mode"
              name="schedule_mode"
              value={scheduleMode}
              onChange={(e) => setScheduleMode(e.target.value as ScheduleMode)}
            >
              <option value="interval">Every interval</option>
              <option value="daily">Daily at time</option>
              <option value="weekly">Weekly</option>
            </Select>
          </Field>
          {scheduleMode === "interval" ? (
            <>
              <Field
                label="Every"
                htmlFor="backup-interval-value"
                hint="Minimum 5 minutes."
              >
                <Input
                  id="backup-interval-value"
                  name="interval_value"
                  type="number"
                  min={1}
                  step={1}
                  value={intervalValue}
                  onChange={(e) => setIntervalValue(e.target.value)}
                  required
                />
              </Field>
              <Field label="Unit" htmlFor="backup-interval-unit">
                <Select
                  id="backup-interval-unit"
                  name="interval_unit"
                  value={intervalUnit}
                  onChange={(e) => setIntervalUnit(e.target.value as IntervalUnit)}
                >
                  <option value="minutes">Minutes</option>
                  <option value="hours">Hours</option>
                  <option value="days">Days</option>
                </Select>
              </Field>
            </>
          ) : null}
          {scheduleMode === "weekly" ? (
            <Field label="Day of week" htmlFor="backup-weekday">
              <Select
                id="backup-weekday"
                name="weekday"
                value={weekday}
                onChange={(e) => setWeekday(Number(e.target.value))}
              >
                {WEEKDAYS.map((day, index) => (
                  <option key={day} value={index}>
                    {day}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {scheduleMode !== "interval" ? (
            <Field
              label={`Time (${initial.timezone || "Asia/Dhaka"})`}
              htmlFor="backup-time"
            >
              <Input
                id="backup-time"
                name="time_of_day"
                type="time"
                value={timeOfDay}
                onChange={(e) => setTimeOfDay(e.target.value)}
                required
              />
            </Field>
          ) : null}
          <Field label="Keep at most (backups)" htmlFor="backup-retention-count">
            <Input
              id="backup-retention-count"
              name="retention_max_count"
              type="number"
              min={1}
              step={1}
              value={maxCount}
              onChange={(e) => setMaxCount(e.target.value)}
              required
            />
          </Field>
          <Field
            label="Delete after (days)"
            htmlFor="backup-retention-age"
            hint="Empty = no age limit."
          >
            <Input
              id="backup-retention-age"
              name="retention_max_age_days"
              type="number"
              min={1}
              step={1}
              value={maxAgeDays}
              onChange={(e) => setMaxAgeDays(e.target.value)}
              placeholder="No limit"
            />
          </Field>
        </div>
        {scheduleMode === "interval" ? (
          <p className="sm-hint" style={{ margin: 0 }}>
            {intervalValid ? (
              <>
                Backs up {intervalSummary(intervalMinutes)}.
                {nextRunPreview ? (
                  <>
                    {" "}
                    Next run after saving, approx.{" "}
                    <DateTimeCell value={nextRunPreview} />.
                  </>
                ) : enabled ? null : (
                  " Turn automatic backups on to start the schedule."
                )}
              </>
            ) : (
              "Minimum interval is 5 minutes so backups don't hammer the database."
            )}
          </p>
        ) : null}
        <p className="sm-hint" style={{ margin: 0 }}>
          Retention keeps the newest {maxCount.trim() || "10"} scheduled/manual backups
          and, separately, the newest {maxCount.trim() || "10"} pre-deploy backups; older
          ones are deleted automatically. The latest successful backup is never deleted.
          Pre-deploy backups are listed in the backups table below and can be deleted like any other backup.
          {initial.last_scheduled_run_at ? (
            <>
              {" "}
              Last scheduled run: <DateTimeCell value={initial.last_scheduled_run_at} />.
            </>
          ) : null}
        </p>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 12,
            borderTop: "1px solid var(--sm-border)",
            paddingTop: 16,
          }}
        >
          <h3 className="sm-card-title" style={{ margin: 0 }}>
            Encryption
          </h3>
          <Switch
            label="Encrypt backups with a password"
            id="backup-encryption-enabled"
            name="encryption_enabled"
            checked={encryptionEnabled}
            onChange={(e) => setEncryptionEnabled(e.target.checked)}
          />
          <p className="sm-hint" style={{ margin: 0 }}>
            Strongly recommended — especially before downloading a backup or migrating to
            new hosting, so the file is useless to anyone who gets hold of it.{" "}
            <strong>
              If the password is forgotten, an encrypted backup CANNOT be restored — there
              is no recovery.
            </strong>{" "}
            Store it somewhere safe, separate from the backup file.
            {initial.encryption_password_set
              ? " A password is already set; leave the field empty to keep it."
              : " No password is set yet."}
          </p>
          {encryptionEnabled ? (
            <div style={{ maxWidth: 360 }}>
              <Field
                label={
                  initial.encryption_password_set
                    ? "New backup password (optional)"
                    : "Backup password"
                }
                htmlFor="backup-encryption-password"
                hint={
                  initial.encryption_password_set
                    ? "Empty keeps the current password. Changing it affects new backups only — older backups still need the password they were created with."
                    : "Use a long, unique password. It is needed every time an encrypted backup is restored."
                }
              >
                <Input
                  id="backup-encryption-password"
                  name="encryption_password"
                  type="password"
                  value={encryptionPassword}
                  onChange={(e) => setEncryptionPassword(e.target.value)}
                  autoComplete="new-password"
                />
              </Field>
            </div>
          ) : null}
        </div>

        <div className="sm-form-actions" style={{ marginTop: 0 }}>
          <Button
            type="submit"
            variant="accent"
            loading={save.isPending}
            disabled={save.isPending || !changed}
          >
            {save.isPending ? "Saving…" : "Save backup settings"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
