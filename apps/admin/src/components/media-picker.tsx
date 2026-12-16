/**
 * MediaPicker — shared "pick from library AND upload new" dialog for
 * every upload spot (favicon, product logo, payment evidence, avatar…).
 *
 * v2 (owner feedback 2026-12-17: picker was not featured/responsive
 * enough and the favicon picker showed empty despite uploads):
 * - Folder filter fixed: "All folders" sends NO folder param. The old
 *   picker sent folder="" which the API reads as root-only, so any
 *   file uploaded into a folder was invisible in every picker.
 * - Restriction-aware empty state: when a spot accepts only some
 *   types (favicon: PNG/SVG), the picker says so and counts how many
 *   library images are hidden by that rule instead of looking empty.
 * - Search (server-side), type chips, folder, sort, grid/list,
 *   preview pane with details, explicit select state + footer action
 *   (double-click picks at once), drag-and-drop anywhere, load more.
 *
 * The picker returns the picked ASSET; callers with their own upload
 * endpoint fetch bytes back with `fetchMediaFile`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  File as FileIcon,
  FileArchive,
  FileText,
  Film,
  Image as ImageIcon,
  LayoutGrid,
  List,
  Music,
  Search,
  Upload,
  X,
} from "lucide-react";
import { ApiClientError } from "../lib/api-client";
import { Button, Dialog, Input, Select, useToast } from "./primitives";
import {
  fetchMediaFolders,
  fetchMediaList,
  formatBytes,
  mediaAcceptForKinds,
  MEDIA_KIND_LABELS,
  MEDIA_KINDS,
  uploadMediaFile,
  type MediaAssetView,
  type MediaLibraryKind,
  type MediaSort,
} from "../lib/media";
import { generateThumbnails } from "../lib/thumbnails";

export interface MediaPickerProps {
  open: boolean;
  onClose: () => void;
  onSelect: (asset: MediaAssetView) => void;
  /** Restrict the library to these kinds (e.g. ["image"] for the favicon). Empty = all kinds. */
  kinds?: MediaLibraryKind[];
  /**
   * Restrict the library to these exact MIME types (server-side).
   * Use when the caller's endpoint accepts fewer types than the whole
   * kind (favicon: PNG/SVG; evidence: PNG/JPEG/WEBP/PDF). Uploads
   * from the picker accept only these types too.
   */
  mimes?: string[];
  /** Assets larger than this are shown disabled; uploads over it are refused. */
  maxBytes?: number;
  /** Short human note about the restriction, e.g. "PNG or SVG, up to 256 KB". */
  acceptNote?: string;
  title?: string;
  /**
   * Show files that fail the mime restriction as disabled with the
   * reason, instead of hiding them (favicon: a JPEG logo must not
   * make the library look empty). Pair with onConvertSelect to offer
   * one-click conversion for convertible images.
   */
  showIncompatible?: boolean;
  /** Convert an incompatible-but-convertible asset and use it. */
  onConvertSelect?: (asset: MediaAssetView) => void | Promise<void>;
  convertLabel?: string;
  /** Start filtered to this folder; uploads go here unless changed. Default: all folders, upload to root. */
  folder?: string;
}

const PICKER_PAGE_SIZE = 36;

const MIME_SHORT_LABELS: Record<string, string> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WEBP",
  "image/gif": "GIF",
  "image/svg+xml": "SVG",
  "application/pdf": "PDF",
  "video/mp4": "MP4",
  "video/webm": "WEBM",
};

export function mimeShortLabel(mime: string): string {
  return MIME_SHORT_LABELS[mime.toLowerCase()] ?? mime;
}

/** Kind → lucide icon, shared with the Media Library section. */
export function mediaKindIcon(kind: MediaLibraryKind) {
  switch (kind) {
    case "image":
      return ImageIcon;
    case "video":
      return Film;
    case "audio":
      return Music;
    case "document":
      return FileText;
    case "archive":
      return FileArchive;
    default:
      return FileIcon;
  }
}

function AssetThumb({ asset, large }: { asset: MediaAssetView; large?: boolean }) {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const Icon = mediaKindIcon(asset.kind);
  if (asset.kind === "image" && !broken) {
    return (
      <img
        src={large ? asset.content_url : (asset.thumb_url ?? asset.content_url)}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setBroken(true)}
        onLoad={() => setLoaded(true)}
        className={loaded ? "sm-picker-img-loaded" : "sm-picker-img-loading"}
      />
    );
  }
  if (asset.kind === "video" && large) {
    return <video src={asset.content_url} controls preload="metadata" />;
  }
  return (
    <span className="sm-picker-thumb-icon">
      <Icon size={large ? 40 : 26} strokeWidth={1.5} />
      {large ? <span>{mimeShortLabel(asset.mime_type)}</span> : null}
    </span>
  );
}

export function MediaPicker({
  open,
  onClose,
  onSelect,
  kinds,
  mimes,
  maxBytes,
  acceptNote,
  title,
  showIncompatible,
  onConvertSelect,
  convertLabel,
  folder,
}: MediaPickerProps) {
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const allowedKinds = useMemo(
    () => (kinds && kinds.length > 0 ? kinds : [...MEDIA_KINDS]),
    [kinds],
  );
  const [kind, setKind] = useState<MediaLibraryKind | "">(
    allowedKinds.length === 1 ? allowedKinds[0]! : "",
  );
  // undefined = ALL folders (no folder param). "" = root only.
  const [currentFolder, setCurrentFolder] = useState<string | undefined>(folder);
  const [sort, setSort] = useState<MediaSort>("newest");
  const [view, setView] = useState<"grid" | "list">("grid");
  const [visible, setVisible] = useState(PICKER_PAGE_SIZE);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    if (open) {
      setQ("");
      setDebouncedQ("");
      setKind(allowedKinds.length === 1 ? allowedKinds[0]! : "");
      setCurrentFolder(folder);
      setSort("newest");
      setVisible(PICKER_PAGE_SIZE);
      setSelectedId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open ]);

  const listQuery = useQuery({
    queryKey: [
      "admin",
      "media-picker",
      { q: debouncedQ, kind: kind || undefined, mimes, folder: currentFolder, sort, limit: visible },
    ],
    queryFn: () =>
      fetchMediaList({
        q: debouncedQ || undefined,
        kind: mimes && !showIncompatible ? undefined : kind || undefined,
        mimes: showIncompatible ? undefined : mimes,
        folder: currentFolder,
        sort,
        limit: visible,
        offset: 0,
      }),
    enabled: open,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });

  const foldersQuery = useQuery({
    queryKey: ["admin", "media-folders"],
    queryFn: fetchMediaFolders,
    enabled: open,
    staleTime: 60_000,
  });

  const rawItems = listQuery.data?.items ?? [];
  const isCompatible = (a: MediaAssetView) =>
    !mimes || mimes.length === 0 || mimes.includes(a.mime_type.toLowerCase());
  const isConvertible = (a: MediaAssetView) =>
    !!onConvertSelect &&
    !isCompatible(a) &&
    ["image/jpeg", "image/webp", "image/gif"].includes(a.mime_type.toLowerCase());
  // Compatible files first; incompatible stay visible (disabled) after.
  const items = showIncompatible
    ? [...rawItems].sort((a, b) => Number(isCompatible(b)) - Number(isCompatible(a)))
    : rawItems;
  const total = listQuery.data?.total ?? 0;
  const selected = items.find((a) => a.id === selectedId) ?? null;
  const isTooLarge = (a: MediaAssetView) => maxBytes !== undefined && a.byte_size > maxBytes;

  // When a mime restriction hides everything, count what the library
  // actually holds so the empty state can explain itself.
  const hiddenCountQuery = useQuery({
    queryKey: ["admin", "media-picker-hidden", { kinds: allowedKinds }],
    queryFn: () =>
      fetchMediaList({
        kind: allowedKinds.length === 1 ? allowedKinds[0] : undefined,
        limit: 1,
        offset: 0,
      }),
    enabled: open && !showIncompatible && !!mimes && mimes.length > 0 && !listQuery.isPending && total === 0 && !debouncedQ,
  });

  const uploadFolder = currentFolder ?? folder ?? "";

  async function handleFiles(files: FileList | File[] | null) {
    const list = files ? Array.from(files) : [];
    if (list.length === 0) return;
    let done = 0;
    let failed = 0;
    let lastUploaded: MediaAssetView | null = null;
    for (const file of list) {
      if (mimes && mimes.length > 0 && !mimes.includes(file.type.toLowerCase())) {
        failed += 1;
        toast({
          title: "Wrong file type",
          message: `${file.name} is ${mimeShortLabel(file.type || "unknown")} — this spot accepts ${mimes.map(mimeShortLabel).join(", ")} only.`,
          variant: "danger",
        });
        continue;
      }
      if (maxBytes !== undefined && file.size > maxBytes) {
        failed += 1;
        toast({
          title: "File too large",
          message: `${file.name} is ${formatBytes(file.size)} — this spot accepts up to ${formatBytes(maxBytes)}.`,
          variant: "danger",
        });
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const thumbnails = await generateThumbnails(file);
        lastUploaded = await uploadMediaFile(file, {
          folder: uploadFolder || undefined,
          thumbnails: thumbnails ?? undefined,
        });
        done += 1;
      } catch (err) {
        failed += 1;
        toast({
          title: "Upload failed",
          message:
            err instanceof ApiClientError
              ? err.message
              : err instanceof Error
                ? err.message
                : `Could not upload ${file.name}.`,
          variant: "danger",
        });
      } finally {
        setUploading((n) => Math.max(0, n - 1));
      }
    }
    if (done > 0) {
      // Make sure the new file is visible: clear search, show its folder.
      setQ("");
      setDebouncedQ("");
      setCurrentFolder(uploadFolder === "" ? undefined : uploadFolder);
      setSort("newest");
      await queryClient.invalidateQueries({ queryKey: ["admin", "media"] });
      await queryClient.invalidateQueries({ queryKey: ["admin", "media-picker"] });
      await queryClient.invalidateQueries({ queryKey: ["admin", "media-folders"] });
      if (lastUploaded) setSelectedId(lastUploaded.id);
      toast({
        title: done === 1 ? "File uploaded" : `${done} files uploaded`,
        message:
          failed > 0
            ? `${failed} file${failed === 1 ? "" : "s"} failed — see the errors above.`
            : "Selected below — press “Use selected” to pick it.",
        variant: "success",
      });
    }
  }

  function pick(asset: MediaAssetView) {
    if (isTooLarge(asset) || !isCompatible(asset)) return;
    onSelect(asset);
    onClose();
  }

  const accept = mimes && mimes.length > 0 ? mimes.join(",") : mediaAcceptForKinds(kinds);
  const restrictionNote =
    acceptNote ??
    (mimes && mimes.length > 0
      ? `${mimes.map(mimeShortLabel).join(", ")} only${maxBytes ? `, up to ${formatBytes(maxBytes)}` : ""}`
      : maxBytes
        ? `Up to ${formatBytes(maxBytes)}`
        : null);
  const hiddenTotal = hiddenCountQuery.data?.total ?? 0;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title ?? "Choose from media library"}
      size="md"
      className="sm-media-picker-dialog"
      footer={
        <>
          <span className="sm-picker-footer-note">
            {selected
              ? selected.original_filename
              : restrictionNote
                ? `Accepts ${restrictionNote}`
                : "Select a file"}
          </span>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {selected && isConvertible(selected) ? (
            <Button
              type="button"
              variant="accent"
              onClick={() => {
                void onConvertSelect?.(selected);
                onClose();
              }}
            >
              {convertLabel ?? "Convert & use"}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="accent"
            disabled={!selected || isTooLarge(selected) || !isCompatible(selected)}
            onClick={() => selected && pick(selected)}
          >
            Use selected
          </Button>
        </>
      }
    >
      <div
        className={`sm-media-picker${dragOver ? " sm-media-picker-dragover" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          void handleFiles(e.dataTransfer.files);
        }}
      >
        {dragOver ? (
          <div className="sm-picker-drop-overlay" aria-hidden="true">
            <Upload size={28} />
            <span>Drop to upload</span>
            {restrictionNote ? <small>{restrictionNote}</small> : null}
          </div>
        ) : null}

        <div className="sm-media-picker-toolbar">
          <div className="sm-picker-search">
            <Search size={14} aria-hidden="true" />
            <Input
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setVisible(PICKER_PAGE_SIZE);
              }}
              placeholder="Search by name or tag…"
              aria-label="Search media library"
              autoComplete="off"
            />
            {q ? (
              <button
                type="button"
                className="sm-picker-search-clear"
                aria-label="Clear search"
                onClick={() => setQ("")}
              >
                <X size={14} />
              </button>
            ) : null}
          </div>
          <Select
            value={currentFolder === undefined ? "__all__" : currentFolder === "" ? "__root__" : currentFolder}
            onChange={(e) => {
              const v = e.target.value;
              setCurrentFolder(v === "__all__" ? undefined : v === "__root__" ? "" : v);
              setVisible(PICKER_PAGE_SIZE);
            }}
            aria-label="Filter by folder"
          >
            <option value="__all__">All folders</option>
            <option value="__root__">(root)</option>
            {(foldersQuery.data ?? [])
              .filter((f) => f !== "")
              .map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
          </Select>
          <Select
            value={sort}
            onChange={(e) => {
              setSort(e.target.value as MediaSort);
              setVisible(PICKER_PAGE_SIZE);
            }}
            aria-label="Sort files"
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="name">Name A–Z</option>
            <option value="size">Largest first</option>
          </Select>
          <div className="sm-picker-view-toggle" role="group" aria-label="View">
            <button
              type="button"
              aria-pressed={view === "grid"}
              aria-label="Grid view"
              className={view === "grid" ? "sm-picker-view-active" : ""}
              onClick={() => setView("grid")}
            >
              <LayoutGrid size={15} />
            </button>
            <button
              type="button"
              aria-pressed={view === "list"}
              aria-label="List view"
              className={view === "list" ? "sm-picker-view-active" : ""}
              onClick={() => setView("list")}
            >
              <List size={15} />
            </button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept={accept}
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              void handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <Button
            type="button"
            variant="secondary"
            disabled={uploading > 0}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} /> {uploading > 0 ? `Uploading ${uploading}…` : "Upload"}
          </Button>
        </div>

        {allowedKinds.length > 1 && !mimes ? (
          <div className="sm-media-kind-chips sm-picker-chips" role="group" aria-label="Filter by type">
            <button
              type="button"
              className={`sm-media-kind-chip${kind === "" ? " sm-media-kind-chip-active" : ""}`}
              aria-pressed={kind === ""}
              onClick={() => {
                setKind("");
                setVisible(PICKER_PAGE_SIZE);
              }}
            >
              All types
            </button>
            {allowedKinds.map((k) => (
              <button
                key={k}
                type="button"
                className={`sm-media-kind-chip${kind === k ? " sm-media-kind-chip-active" : ""}`}
                aria-pressed={kind === k}
                onClick={() => {
                  setKind(k);
                  setVisible(PICKER_PAGE_SIZE);
                }}
              >
                {MEDIA_KIND_LABELS[k]}
              </button>
            ))}
          </div>
        ) : restrictionNote ? (
          <p className="sm-picker-restriction">
            {showIncompatible
              ? `This spot accepts ${restrictionNote}. Other files are shown disabled${onConvertSelect ? " — convertible images can be converted in one click" : ""}.`
              : `Showing ${restrictionNote} files only — other library files are hidden here.`}
          </p>
        ) : null}

        <div className="sm-picker-body">
          <div className="sm-picker-main">
            {listQuery.isPending ? (
              <div className="sm-media-grid sm-media-grid-picker" aria-label="Loading media">
                {Array.from({ length: 12 }).map((_, i) => (
                  <div key={i} className="sm-picker-skeleton" />
                ))}
              </div>
            ) : listQuery.isError ? (
              <div className="sm-picker-empty">
                <p>
                  {listQuery.error instanceof Error
                    ? listQuery.error.message
                    : "Could not load the media library."}
                </p>
                <Button variant="secondary" size="sm" onClick={() => void listQuery.refetch()}>
                  Retry
                </Button>
              </div>
            ) : items.length === 0 ? (
              <div className="sm-picker-empty">
                <ImageIcon size={28} strokeWidth={1.5} aria-hidden="true" />
                <p>
                  {debouncedQ
                    ? `No files match “${debouncedQ}”.`
                    : hiddenTotal > 0
                      ? `No ${restrictionNote ?? "matching"} file in the library yet — ${hiddenTotal} other file${hiddenTotal === 1 ? " is" : "s are"} hidden by this spot's type rule.`
                      : currentFolder !== undefined
                        ? "This folder has no matching files."
                        : "The library is empty."}
                </p>
                <p className="sm-muted">
                  Upload {restrictionNote ? `a ${restrictionNote} file` : "a file"} with the
                  Upload button, or drag &amp; drop it anywhere here.
                </p>
                {currentFolder !== undefined || debouncedQ ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setQ("");
                      setCurrentFolder(undefined);
                    }}
                  >
                    Show all folders
                  </Button>
                ) : null}
              </div>
            ) : view === "grid" ? (
              <div className="sm-media-grid sm-media-grid-picker">
                {items.map((asset) => {
                  const tooLarge = isTooLarge(asset);
                  const incompatible = !isCompatible(asset);
                  const isSelected = asset.id === selectedId;
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      className={`sm-media-card sm-picker-card${isSelected ? " sm-picker-card-selected" : ""}${tooLarge || incompatible ? " sm-picker-card-disabled" : ""}`}
                      aria-pressed={isSelected}
                      title={
                        tooLarge
                          ? `${asset.original_filename} · ${formatBytes(asset.byte_size)} — too large for this spot`
                          : `${asset.original_filename} · ${formatBytes(asset.byte_size)}`
                      }
                      onClick={() => setSelectedId(asset.id)}
                      onDoubleClick={() => pick(asset)}
                    >
                      <span className="sm-media-thumb sm-picker-thumb">
                        <AssetThumb asset={asset} />
                        {isSelected ? (
                          <span className="sm-picker-check">
                            <Check size={13} />
                          </span>
                        ) : null}
                        {tooLarge ? (
                          <span className="sm-picker-badge">Too large</span>
                        ) : incompatible ? (
                          <span className="sm-picker-badge sm-picker-badge-warn">
                            {isConvertible(asset) ? "Convert to PNG" : `${mimeShortLabel(asset.mime_type)} not accepted`}
                          </span>
                        ) : null}
                      </span>
                      <span className="sm-media-card-name">{asset.original_filename}</span>
                      <span className="sm-media-card-meta">
                        {mimeShortLabel(asset.mime_type)} · {formatBytes(asset.byte_size)}
                        {asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="sm-picker-list">
                {items.map((asset) => {
                  const tooLarge = isTooLarge(asset);
                  const incompatible = !isCompatible(asset);
                  const isSelected = asset.id === selectedId;
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      className={`sm-picker-row${isSelected ? " sm-picker-row-selected" : ""}${tooLarge || incompatible ? " sm-picker-card-disabled" : ""}`}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedId(asset.id)}
                      onDoubleClick={() => pick(asset)}
                    >
                      <span className="sm-picker-row-thumb">
                        <AssetThumb asset={asset} />
                      </span>
                      <span className="sm-picker-row-name">{asset.original_filename}</span>
                      <span className="sm-picker-row-meta">
                        {mimeShortLabel(asset.mime_type)}
                        {asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ""}
                      </span>
                      <span className="sm-picker-row-meta">{formatBytes(asset.byte_size)}</span>
                      <span className="sm-picker-row-meta sm-picker-row-folder">
                        {asset.folder === "" ? "(root)" : asset.folder}
                      </span>
                      {tooLarge ? (
                        <span className="sm-picker-badge">Too large</span>
                      ) : incompatible ? (
                        <span className="sm-picker-badge sm-picker-badge-warn">
                          {isConvertible(asset) ? "Convert to PNG" : "Not accepted"}
                        </span>
                      ) : null}
                      {isSelected ? <Check size={15} aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            )}

            {total > 0 ? (
              <div className="sm-picker-pager">
                <span className="sm-muted">
                  Showing {items.length} of {total}
                </span>
                {total > items.length ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={listQuery.isFetching}
                    onClick={() => setVisible((v) => v + PICKER_PAGE_SIZE)}
                  >
                    {listQuery.isFetching ? "Loading…" : `Load more (${total - items.length} left)`}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          <aside className="sm-picker-preview" aria-label="Selected file details">
            {selected ? (
              <>
                <div className="sm-picker-preview-media">
                  <AssetThumb asset={selected} large />
                </div>
                <p className="sm-picker-preview-name" title={selected.original_filename}>
                  {selected.original_filename}
                </p>
                {!isCompatible(selected) ? (
                  <div className="sm-picker-incompatible">
                    <p>
                      {mimeShortLabel(selected.mime_type)} is not accepted here
                      {restrictionNote ? ` (${restrictionNote})` : ""}.
                    </p>
                    {isConvertible(selected) ? (
                      <Button
                        type="button"
                        variant="accent"
                        size="sm"
                        onClick={() => {
                          void onConvertSelect?.(selected);
                          onClose();
                        }}
                      >
                        {convertLabel ?? "Convert to PNG & use"}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <dl className="sm-media-facts sm-picker-facts">
                  <div>
                    <dt>Type</dt>
                    <dd>
                      {mimeShortLabel(selected.mime_type)} · {MEDIA_KIND_LABELS[selected.kind]}
                    </dd>
                  </div>
                  <div>
                    <dt>Size</dt>
                    <dd>
                      {formatBytes(selected.byte_size)}
                      {isTooLarge(selected) && maxBytes
                        ? ` — over the ${formatBytes(maxBytes)} limit`
                        : ""}
                    </dd>
                  </div>
                  {selected.width && selected.height ? (
                    <div>
                      <dt>Dimensions</dt>
                      <dd>
                        {selected.width} × {selected.height}px
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Folder</dt>
                    <dd>{selected.folder === "" ? "(root)" : selected.folder}</dd>
                  </div>
                  {selected.tags.length > 0 ? (
                    <div>
                      <dt>Tags</dt>
                      <dd>{selected.tags.join(", ")}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Uploaded</dt>
                    <dd>{new Date(selected.created_at).toLocaleString()}</dd>
                  </div>
                </dl>
              </>
            ) : (
              <div className="sm-picker-preview-empty">
                <ImageIcon size={26} strokeWidth={1.5} aria-hidden="true" />
                <p>Select a file to preview it here.</p>
                <p className="sm-muted">Double-click a file to use it at once.</p>
              </div>
            )}
          </aside>
        </div>
      </div>
    </Dialog>
  );
}
