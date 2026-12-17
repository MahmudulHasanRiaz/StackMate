/**
 * General settings (Auth + Email batch, owner order 2026-11-16) — Settings area.
 *
 * Route (registered in router.tsx, under the Settings shell):
 *   /settings/general
 *
 * Endpoints used (all `users.manage`):
 *   GET  /api/v1/admin/general-settings
 *   PUT  /api/v1/admin/general-settings
 *   POST /api/v1/admin/general-settings/favicon
 *
 * Every setting renders somewhere visible — no dead stored values:
 *   App Name ......... sidebar/topbar brand + document-title fallback.
 *   App Title ........ the browser tab (document.title).
 *   App Description .. meta description + the login page tagline.
 *   Support Email .... the login page contact for staff who cannot sign in.
 *   Favicon .......... PNG/ICO/SVG, ≤256KB, stored in the selected
 *                      storage driver (server-side key) and served
 *                      publicly at /api/v1/favicon; the tab icon
 *                      updates when it is uploaded or removed. Pick
 *                      from the media library (PNG/SVG) or upload
 *                      directly — the library picker is the shared
 *                      MediaPicker (PLAN §31).
 * A save invalidates the public general-config query, so the new values
 * apply immediately with no reload and no redeploy.
 */
import { useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest, ApiClientError } from "../lib/api-client";
import { PageHeader, useAdminMutation } from "../lib/section-kit";
import {
  GENERAL_CONFIG_QUERY_KEY,
  type GeneralConfig,
} from "../lib/general-config";
import {
  Alert,
  Button,
  ErrorState,
  Field,
  Input,
  TableSkeleton,
  Textarea,
  useToast,
  GroupField,
} from "../components/primitives";
import { MediaPicker } from "../components/media-picker";
import { convertImageFileToPng,
  fetchMediaFile, type MediaAssetView } from "../lib/media";

interface GeneralSettingsView extends GeneralConfig {
  public_base_url: string;
  favicon_content_type: string | null;
  favicon_byte_size: number | null;
  logo_content_type: string | null;
  logo_byte_size: number | null;
  logo_dark_content_type: string | null;
  logo_dark_byte_size: number | null;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // "data:<mime>;base64,<payload>" — the API takes the payload only.
      resolve(result.split(",", 2)[1] ?? "");
    };
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.readAsDataURL(file);
  });
}

export function GeneralSettingsSection() {
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["admin", "general-settings"],
    queryFn: () =>
      apiRequest<GeneralSettingsView>("/api/v1/admin/general-settings"),
  });
  if (isLoading) return <TableSkeleton rows={6} />;
  if (error || !data) {
    return (
      <ErrorState
        message={error instanceof Error ? error.message : "Could not load general settings."}
        onRetry={() => void refetch()}
      />
    );
  }
  return <GeneralSettingsForm initial={data} />;
}

function GeneralSettingsForm({ initial }: { initial: GeneralSettingsView }) {
  const [appName, setAppName] = useState(initial.app_name);
  const [appTitle, setAppTitle] = useState(initial.app_title);
  const [appDescription, setAppDescription] = useState(initial.app_description);
  const [supportEmail, setSupportEmail] = useState(initial.support_email);
  const [publicBaseUrl, setPublicBaseUrl] = useState(initial.public_base_url ?? "");
  const [faviconUrl, setFaviconUrl] = useState<string | null>(initial.favicon_url);
  const [faviconInfo, setFaviconInfo] = useState(
    initial.favicon_content_type
      ? `${initial.favicon_content_type}${initial.favicon_byte_size != null ? ` · ${Math.round(initial.favicon_byte_size / 1024)} KB` : ""}`
      : null
  );
  const [logoUrl, setLogoUrl] = useState<string | null>(initial.logo_url);
  const [logoDarkUrl, setLogoDarkUrl] = useState<string | null>(initial.logo_dark_url);
  const [brandColor, setBrandColor] = useState(initial.brand_color ?? "");
  const [logoPicker, setLogoPicker] = useState<"logo" | "logo_dark" | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const saveMutation = useAdminMutation<GeneralSettingsView, void>({
    mutationFn: () =>
      apiRequest<GeneralSettingsView>("/api/v1/admin/general-settings", {
        method: "PUT",
        body: JSON.stringify({
          app_name: appName,
          app_title: appTitle,
          app_description: appDescription,
          support_email: supportEmail,
          public_base_url: publicBaseUrl,
          brand_color: brandColor,
        }),
      }),
    invalidateKeys: [GENERAL_CONFIG_QUERY_KEY],
    successTitle: "General settings saved",
    successMessage: "The new name, title, description, and support email are live now.",
  });

  const removeMutation = useAdminMutation<GeneralSettingsView, void>({
    mutationFn: () =>
      apiRequest<GeneralSettingsView>("/api/v1/admin/general-settings", {
        method: "PUT",
        body: JSON.stringify({ clear_favicon: true }),
      }),
    invalidateKeys: [GENERAL_CONFIG_QUERY_KEY],
    successTitle: "Favicon removed",
    onSuccess: () => {
      setFaviconUrl(null);
      setFaviconInfo(null);
    },
  });


  async function handleLogoFile(kind: "logo" | "logo_dark", file: File | undefined) {
    if (!file) return;
    setFormError(null);
    setUploading(true);
    try {
      const base64 = await fileToBase64(file);
      const stored = await apiRequest<{ logo_url: string; content_type: string; byte_size: number }>(
        "/api/v1/admin/general-settings/logo",
        { method: "POST", body: JSON.stringify({ filename: file.name, content_type: file.type, content_base64: base64, kind }) }
      );
      const url = `${stored.logo_url}?v=${Date.now()}`;
      if (kind === "logo") setLogoUrl(url); else setLogoDarkUrl(url);
      toast({ title: "Logo uploaded", message: "The brand logo updates everywhere now.", variant: "success" });
      void queryClient.invalidateQueries({ queryKey: GENERAL_CONFIG_QUERY_KEY });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Logo upload failed.");
    } finally {
      setUploading(false);
    }
  }

  async function handleLogoLibraryPick(kind: "logo" | "logo_dark", asset: MediaAssetView) {
    setLogoPicker(null);
    try {
      const file = await fetchMediaFile(asset);
      await handleLogoFile(kind, file);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Logo pick failed.");
    }
  }

  async function removeLogo(kind: "logo" | "logo_dark") {
    try {
      await apiRequest("/api/v1/admin/general-settings", {
        method: "PUT",
        body: JSON.stringify(kind === "logo" ? { clear_logo: true } : { clear_logo_dark: true }),
      });
      if (kind === "logo") setLogoUrl(null); else setLogoDarkUrl(null);
      void queryClient.invalidateQueries({ queryKey: GENERAL_CONFIG_QUERY_KEY });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Logo remove failed.");
    }
  }

  async function handleFaviconFile(file: File | undefined) {
    if (!file) return;
    setFormError(null);
    setUploading(true);
    try {
      const base64 = await fileToBase64(file);
      const stored = await apiRequest<{
        favicon_url: string;
        content_type: string;
        byte_size: number;
      }>("/api/v1/admin/general-settings/favicon", {
        method: "POST",
        body: JSON.stringify({
          filename: file.name,
          content_type: file.type,
          content_base64: base64,
        }),
      });
      setFaviconUrl(`${stored.favicon_url}?v=${Date.now()}`);
      setFaviconInfo(
        `${stored.content_type} · ${Math.round(stored.byte_size / 1024)} KB`
      );
      toast({ title: "Favicon uploaded", message: "The browser tab icon updates now.", variant: "success" });
      // Refresh the public config so the new icon applies immediately.
      void queryClient.invalidateQueries({ queryKey: GENERAL_CONFIG_QUERY_KEY });
    } catch (err) {
      setFormError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Favicon upload failed."
      );
    } finally {
      setUploading(false);
    }
  }

  // Library pick (PLAN §31): fetch the picked file's bytes back
  // through its authenticated content URL, then run the unchanged
  // favicon upload — the favicon keeps its own storage key
  // (branding/favicon-<sha256>), it is NOT the library row. ICO is
  // not a library type, so the picker offers PNG/SVG only; ICO still
  // works via direct upload.
  async function handleLibraryPick(asset: MediaAssetView) {
    try {
      const file = await fetchMediaFile(asset);
      await handleFaviconFile(file);
    } catch (err) {
      setFormError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Could not use the selected file."
      );
    }
  }

  // JPEG/WebP/GIF logo → PNG favicon in one click (canvas resize).
  async function handleConvertPick(asset: MediaAssetView) {
    try {
      const file = await fetchMediaFile(asset);
      const png = await convertImageFileToPng(file, { maxDim: 512, maxBytes: 256 * 1024 });
      await handleFaviconFile(png);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Could not convert the selected image.",
      );
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    saveMutation.mutate();
  }

  return (
    <div>
      <PageHeader
        title="General"
        breadcrumb={[{ label: "Settings" }, { label: "General" }]}
        help="App-wide settings. Everything here is live as soon as you save — no redeploy. The name shows in the sidebar and as the tab-title fallback, the title is the browser tab, the description is the login page tagline and meta description, and the support email is the contact shown on the sign-in page."
      />
      {formError ? <Alert variant="danger">{formError}</Alert> : null}
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 16, maxWidth: 640 }}>
        <Field label="App name" htmlFor="general-app-name" hint="Sidebar and topbar brand. Shown when no tab title is set.">
          <Input
            id="general-app-name"
            name="app_name"
            value={appName}
            onChange={(e) => setAppName(e.target.value)}
            maxLength={120}
            required
            // D-09: "off" is ignored by browsers and blocks password
            // managers from offering the right fill; "organization"
            // is the correct token for an app/organization name.
            autoComplete="organization"
          />
        </Field>
        <Field label="App title" htmlFor="general-app-title" hint="The browser tab title.">
          <Input
            id="general-app-title"
            name="app_title"
            value={appTitle}
            onChange={(e) => setAppTitle(e.target.value)}
            maxLength={120}
            required
            autoComplete="organization"
          />
        </Field>
        <Field label="App description" htmlFor="general-app-description" hint="Short tagline — shown on the sign-in page and used as the meta description.">
          <Textarea
            id="general-app-description"
            name="app_description"
            value={appDescription}
            onChange={(e) => setAppDescription(e.target.value)}
            maxLength={500}
            rows={3}
          />
        </Field>
        <Field label="Support email" htmlFor="general-support-email" hint="Shown on the sign-in page for staff who cannot sign in. Leave empty to hide it.">
          <Input
            id="general-support-email"
            name="support_email"
            type="email"
            value={supportEmail}
            onChange={(e) => setSupportEmail(e.target.value)}
            maxLength={200}
            // D-09: the email token lets the browser offer the right
            // address instead of treating this as a generic text field.
            autoComplete="email"
            placeholder="support@example.com"
          />
        </Field>
        <Field label="Public base URL" htmlFor="general-public-base-url" hint="Base URL for links in outgoing email (invitation, password reset, 2FA recovery). Leave empty to use the deployment's configured domain (env APP_URL / CANONICAL_HOST). Auth and trusted origins stay in deployment config for security.">
          <Input
            id="general-public-base-url"
            name="public_base_url"
            type="url"
            value={publicBaseUrl}
            onChange={(e) => setPublicBaseUrl(e.target.value)}
            maxLength={253}
            autoComplete="url"
            placeholder="https://app.example.com"
          />
        </Field>

        {([
          { kind: "logo" as const, label: "App logo", url: logoUrl, hint: "Shown in the sidebar, topbar, sign-in and emails. PNG, JPEG, WebP or SVG, up to 1 MB." },
          { kind: "logo_dark" as const, label: "App logo (dark theme)", url: logoDarkUrl, hint: "Optional dark-theme version. Empty = the app logo is used in both themes." },
        ]).map((row) => (
          <GroupField key={row.kind} label={row.label} hint={row.hint}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              {row.url ? (
                <img src={row.url} alt={row.label} height={32} style={{ maxWidth: 160, objectFit: "contain", border: "1px solid var(--sm-border)", borderRadius: 4, background: "var(--sm-surface)", padding: 4 }} />
              ) : (
                <span className="sm-muted">No logo uploaded</span>
              )}
              <label className="sm-btn sm-btn-secondary" style={{ cursor: "pointer" }}>
                {uploading ? "Uploading…" : row.url ? "Replace logo" : "Upload logo"}
                <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" style={{ display: "none" }}
                  onChange={(e) => { void handleLogoFile(row.kind, e.target.files?.[0]); e.target.value = ""; }} />
              </label>
              <Button type="button" variant="secondary" disabled={uploading} onClick={() => setLogoPicker(row.kind)}>
                Choose from library
              </Button>
              {row.url ? (
                <Button type="button" variant="secondary" onClick={() => void removeLogo(row.kind)}>Remove</Button>
              ) : null}
            </div>
          </GroupField>
        ))}
        <Field label="Brand color" htmlFor="general-brand-color" hint="Full dashboard theme color — backgrounds, hover, borders, badges and charts derive from it. Leave empty for the built-in color.">
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input id="general-brand-color" type="color" value={brandColor || "#00e599"}
              onChange={(e) => setBrandColor(e.target.value)}
              style={{ width: 44, height: 32, padding: 0, border: "1px solid var(--sm-border)", borderRadius: 4, background: "transparent" }} />
            <Input value={brandColor} onChange={(e) => setBrandColor(e.target.value)} placeholder="#00e599" maxLength={7} style={{ maxWidth: 120 }} />
            {brandColor ? <Button type="button" variant="secondary" onClick={() => setBrandColor("")}>Clear</Button> : null}
          </div>
        </Field>
        <GroupField label="Favicon" hint="PNG, ICO, or SVG, up to 256 KB. Stored in the selected storage driver (Settings → Storage) and served at /api/v1/favicon.">
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {faviconUrl ? (
              <img
                src={faviconUrl}
                alt="Current favicon"
                width={32}
                height={32}
                style={{ border: "1px solid var(--sm-border)", borderRadius: 4, background: "var(--sm-surface)" }}
              />
            ) : (
              <span className="sm-muted">No favicon uploaded</span>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/x-icon,image/vnd.microsoft.icon,image/svg+xml,.png,.ico,.svg"
              style={{ display: "none" }}
              onChange={(e) => {
                void handleFaviconFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="secondary"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? "Uploading…" : faviconUrl ? "Replace favicon" : "Upload favicon"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={uploading}
              onClick={() => setPickerOpen(true)}
            >
              Choose from library
            </Button>
            {faviconUrl ? (
              <Button
                type="button"
                variant="secondary"
                disabled={removeMutation.isPending}
                onClick={() => removeMutation.mutate()}
              >
                Remove
              </Button>
            ) : null}
          </div>
          {faviconInfo ? <div className="sm-muted" style={{ marginTop: 6 }}>{faviconInfo}</div> : null}
        </GroupField>
        <div className="sm-form-actions">
          <Button type="submit" variant="accent" disabled={saveMutation.isPending}>
            {saveMutation.isPending ? "Saving…" : "Save general settings"}
          </Button>
        </div>
      </form>
      <MediaPicker
        open={logoPicker !== null}
        onClose={() => setLogoPicker(null)}
        onSelect={(asset) => { if (logoPicker) void handleLogoLibraryPick(logoPicker, asset); }}
        kinds={["image"]}
        mimes={["image/png", "image/jpeg", "image/webp", "image/svg+xml"]}
        maxBytes={1024 * 1024}
        acceptNote="PNG, JPEG, WebP or SVG, up to 1 MB"
        showIncompatible
        title="Choose logo from media library"
      />
      <MediaPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(asset) => void handleLibraryPick(asset)}
        kinds={["image"]}
        mimes={["image/png", "image/svg+xml"]}
        maxBytes={256 * 1024}
        acceptNote="PNG or SVG, up to 256 KB"
        showIncompatible
        onConvertSelect={(asset) => void handleConvertPick(asset)}
        convertLabel="Convert to PNG & use"
        title="Choose favicon from media library"
      />
    </div>
  );
}
