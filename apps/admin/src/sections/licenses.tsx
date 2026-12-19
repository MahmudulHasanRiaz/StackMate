/**
 * Licenses & Activations — list + detail + "Validate a key" (spec §4.1/§4.2).
 *
 * Routes (wired by the parent in router.tsx): /licenses and
 * /licenses/$licenseId. Search, page, pageSize and the status filter are
 * URL-backed via the route's search params. Navigation uses
 * router.history.push because the routes are registered by the parent
 * after this file lands — typed Link/navigate cannot reference them
 * until then.
 *
 * API (verified in apps/api/src/app.ts):
 *  - GET /api/v1/admin/licenses — licenses.read; list strips
 *    license_key_hash + issued_raw_key_once; embeds customer_name,
 *    product_code/name, active_activations_count, expires_date_display.
 *  - GET /api/v1/admin/licenses/:id — licenses.read; same shape plus
 *    customer_email and entitlement_snapshots (lic.snapshots). The key
 *    hash is stripped — a full key is NEVER rendered here.
 *  - GET /api/v1/admin/licenses/:id/activations — licenses.read.
 *  - POST /api/v1/admin/licenses/:id/activations/:activationId/deactivate
 *    — licenses.manage; frees one seat, sets status "deactivated";
 *    409 when already deactivated.
 *  - POST /api/v1/admin/licenses/:id/{suspend|resume|revoke} —
 *    suspend/resume need licenses.manage, revoke needs licenses.revoke.
 *    Revoke also deactivates every active activation.
 *  - POST /api/v1/licenses/validate — PUBLIC license client route
 *    (no staff permission; rate-limited). Requires license_key,
 *    product_code, installation_id. Succeeds only when that installation
 *    is active for the license; returns valid, license_number,
 *    license_status, entitlement_version, entitlement_expires_at,
 *    next_validation_after — and an entitlement_token, which is
 *    deliberately NOT rendered anywhere in this file.
 *  - POST /api/v1/admin/licenses/manual-grants — licenses.manage;
 *    manual grant dialog (E-07) below. The issued key is shown once
 *    and never stored.
 *  - POST /api/v1/admin/licenses/:id/activations/:activationId/transfer
 *    — licenses.manage; transfer dialog (E-03) on the detail page.
 *    Body shape is the assumed { new_installation_id,
 *    new_domain_normalized, reason } — the API worker aligns it.
 */
import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouter, useSearch } from "@tanstack/react-router";
import type { ListTableColumnDef } from "../lib/section-kit";
import { Copy, Eye, EyeOff, KeyRound, RefreshCw } from "lucide-react";
import { apiRequest, ApiClientError } from "../lib/api-client";
import { ddmmyyyyToIso, normalizeDateInput } from "../lib/dates";
import { detailKey, listKey } from "../lib/query";
import { copyText, ClipboardUnavailableError } from "../lib/clipboard";
import {
  DetailLayout,
  ListTable,
  PageHeader,
  apiErrorMessage,
  detailLabelResolver,
  loadListOptions,
  parseListSearch,
  useAdminDetail,
  useAdminList,
  useAdminMutation,
  useIdempotencyKey,
} from "../lib/section-kit";
import {
  Alert,
  Button,
  Card,
  CopyButton,
  DateCell,
  DateTimeCell,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Input,
  SearchableSelect,
  Select,
  StatusBadge,
  TableSkeleton,
  DetailSkeleton,
  Textarea,
  useConfirm,
} from "../components/primitives";
import {
  buildEntitlements,
  draftFromSnapshot,
  loadAllProductFeatures,
  type EntitlementDraftValues,
} from "../lib/license-entitlements";
import type { CustomerDto } from "./customers";
import type { FeatureDto } from "./features";
import type { ProductListItem } from "./products";

/* ------------------------------------------------------------------ */
/* DTOs (shapes verified against apps/api/src/app.ts + store.ts)        */
/* ------------------------------------------------------------------ */
interface LicenseListItem {
  id: string;
  license_number: string;
  license_key_hint: string;
  product_id: string;
  customer_id: string;
  status: string;
  activation_limit: number;
  max_domains?: number;
  domains?: LicenseDomain[];
  valid_from: string;
  expires_at: string | null;
  grace_until: string | null;
  issued_at: string;
  customer_name: string | null;
  product_code: string | null;
  product_name: string | null;
  active_activations_count: number;
  expires_date_display: string;
}

interface EntitlementSnapshot {
  id: string;
  version_number: number;
  source_type: string;
  effective_at: string;
  reason: string | null;
  items: Array<{
    feature_key_snapshot: string;
    value_type_snapshot?: string;
    entitlement_value?: unknown;
    unit_snapshot?: string | null;
  }>;
}

interface LicenseDetail extends LicenseListItem {
  customer_email: string | null;
  license_key_recoverable?: boolean;
  license_key_regenerated_at?: string | null;
  license_key_last_revealed_at?: string | null;
  current_entitlement_snapshot_id?: string;
  entitlement_snapshots: EntitlementSnapshot[];
  // Detail response embeds activations (safeLicenseOf) — the SPA
  // must not pay a second list call for the same rows
  // (Hyperdrive deep-cut 2026-12-19).
  activations?: LicenseActivation[];
}

interface LicenseDomain {
  id: string;
  license_id: string;
  domain_normalized: string;
  source: "pre_registered" | "auto";
  last_seen_at: string | null;
  created_at: string;
}

interface LicenseActivation {
  id: string;
  license_id: string;
  domain_normalized: string | null;
  environment: string;
  status: string;
  activated_at: string;
  last_seen_at: string;
  deactivated_at: string | null;
}

interface ValidateResult {
  valid: boolean;
  license_number: string;
  license_status: string;
  domain?: string | null;
  domain_usage?: { registered_count: number; max_domains: number; mode: string };
  entitlement_version: number;
  entitlement_expires_at: string;
  next_validation_after: string;
  // NOTE: the API also returns an entitlement_token (signed JWT).
  // It is never read or rendered here.
}

const LICENSE_STATUSES = ["pending", "active", "expired", "suspended", "revoked"] as const;

function sentenceCase(value: string): string {
  const words = value.replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/* ------------------------------------------------------------------ */
/* List + Validate a key                                               */
/* ------------------------------------------------------------------ */
export function LicensesSection() {
  const router = useRouter();
  const rawSearch = useSearch({ strict: false }) as unknown as Record<string, unknown>;
  const parsed = parseListSearch(rawSearch);
  const page = parsed.page ?? 1;
  const pageSize = parsed.pageSize ?? 25;
  const statusParam = typeof rawSearch.status === "string" ? rawSearch.status : "all";
  const statusFilter = (LICENSE_STATUSES as readonly string[]).includes(statusParam)
    ? statusParam
    : "all";
  // D-01: server sort (?sort=created_at:asc|desc — the API supports
  // it) + server status filter, threaded into the list query.
  const [sort, setSort] = useState<string | undefined>(undefined);
  const [grantOpen, setGrantOpen] = useState(false);

  const query = useAdminList<LicenseListItem>("licenses", "/api/v1/admin/licenses", {
    q: parsed.q,
    page,
    pageSize,
    extra: {
      ...(statusFilter !== "all" ? { status: statusFilter } : {}),
      ...(sort ? { sort } : {}),
    },
  });

  const updateSearch = (patch: {
    q?: string;
    page?: number;
    pageSize?: number;
    status?: string;
  }) => {
    const nextQ = patch.q !== undefined ? patch.q : parsed.q;
    const nextPage = patch.page !== undefined ? patch.page : page;
    const nextPageSize = patch.pageSize !== undefined ? patch.pageSize : pageSize;
    const nextStatus = patch.status !== undefined ? patch.status : statusFilter;
    const params = new URLSearchParams();
    if (nextQ) params.set("q", nextQ);
    if (nextPage > 1) params.set("page", String(nextPage));
    if (nextPageSize !== 25) params.set("pageSize", String(nextPageSize));
    if (nextStatus !== "all") params.set("status", nextStatus);
    const qs = params.toString();
    router.history.push(`/licenses${qs ? `?${qs}` : ""}`);
  };

  const filtered = useMemo(() => {
    const items = query.data ?? [];
    if (statusFilter === "all") return items;
    return items.filter((l) => l.status === statusFilter);
  }, [query.data, statusFilter]);

  const columns: ListTableColumnDef<LicenseListItem, unknown>[] = useMemo(
    () => [
      {
        accessorKey: "license_number",
        header: "License",
        cell: ({ row }) => (
          <span className="sm-mono">
            {row.original.license_number}
            <CopyButton value={row.original.license_number} label="Copy license number" />
          </span>
        ),
      },
      {
        accessorKey: "license_key_hint",
        header: "Key hint",
        cell: ({ row }) => <span className="sm-mono">{row.original.license_key_hint}</span>,
      },
      {
        accessorKey: "product_name",
        header: "Product",
        cell: ({ row }) => (
          <span>
            {row.original.product_name ?? "—"}
            <span className="sm-hint">
              {row.original.product_code ? ` ${row.original.product_code}` : ""}
            </span>
          </span>
        ),
      },
      {
        accessorKey: "customer_name",
        header: "Customer",
        cell: ({ row }) => row.original.customer_name ?? "—",
      },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        id: "activations",
        header: "Activations",
        cell: ({ row }) => (
          <span className="sm-tabular">
            {row.original.active_activations_count} / {row.original.activation_limit}
          </span>
        ),
      },
      {
        id: "domains",
        header: "Domains",
        cell: ({ row }) => (
          <span className="sm-tabular">
            {(row.original.domains ?? []).length} / {row.original.max_domains ?? row.original.activation_limit}
          </span>
        ),
      },
      {
        accessorKey: "expires_date_display",
        header: "Expires",
        cell: ({ row }) => (
          <span className="sm-tabular">{row.original.expires_date_display}</span>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        cell: ({ row }) => (
          <Button
            variant="ghost"
            size="sm"
            icon={Eye}
            onClick={() => router.history.push(`/licenses/${row.original.id}`)}
          >
            View
          </Button>
        ),
      },
    ],
    [router],
  );

  return (
    <section aria-labelledby="licenses-heading">
      <PageHeader headingId="licenses-heading"
        breadcrumb={[{ label: "Licenses & Activations" }]}
        title="Licenses & Activations"
        help="Issued licenses, activation seats, and key checks"
        action={
          <Button variant="primary" icon={KeyRound} onClick={() => setGrantOpen(true)}>
            Manual grant
          </Button>
        }
      />
      <ListTable
        columns={columns}
        data={filtered}
        serverSearch
        serverPagination
        serverSort={{ sortableColumns: ["created_at"], value: sort, onChange: setSort }}
        refreshSection="licenses"
        filtersActive={statusFilter !== "all"}
        total={query.total}
        search={parsed.q ?? ""}
        onSearchChange={(q) => updateSearch({ q, page: 1 })}
        page={page}
        onPageChange={(page) => updateSearch({ page })}
        pageSize={pageSize}
        onPageSizeChange={(pageSize) => updateSearch({ pageSize, page: 1 })}
        isLoading={query.isPending}
        isError={query.isError}
        error={query.error}
        onRetry={() => void query.refetch()}
        emptyIcon={KeyRound}
        emptyTitle="No licenses yet"
        emptyBody="Licenses appear here when an order or manual grant issues one."
        toolbar={
          <Select
            id="licenses-status-filter"
            name="status"
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => updateSearch({ status: e.target.value, page: 1 })}
          >
            <option value="all">All statuses</option>
            {LICENSE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {sentenceCase(s)}
              </option>
            ))}
          </Select>
        }
        getRowId={(row) => row.id}
      />
      <ValidateKeyCard />
      {grantOpen ? <ManualGrantDialog onClose={() => setGrantOpen(false)} /> : null}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Manual grant — POST /api/v1/admin/licenses/manual-grants (E-07)     */
/* The issued key is shown ONCE and never stored: it lives only in    */
/* this dialog's state and is dropped when the dialog closes.          */
/* ------------------------------------------------------------------ */
/** All active product features, paged past the API 100 limit cap. */
function useAllProductFeatures(productId: string) {
  return useQuery({
    queryKey: ["admin", "products", productId, "features", "all"],
    queryFn: () => loadAllProductFeatures(productId),
    enabled: productId !== "",
  });
}

/**
 * Entitlement snapshot editor shared by manual grant and licence
 * detail amend. Shows every feature (search + bulk actions), never a
 * truncated first page. Blank = omitted (product default / removed
 * from the snapshot); saving sends the complete set.
 */
function EntitlementEditor({
  features,
  values,
  onChange,
  idPrefix,
}: {
  features: FeatureDto[];
  values: EntitlementDraftValues;
  onChange: (next: EntitlementDraftValues) => void;
  idPrefix: string;
}) {
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const visible = q
    ? features.filter(
        (f) =>
          f.name.toLowerCase().includes(q) ||
          f.feature_key.toLowerCase().includes(q),
      )
    : features;
  const setAllBoolean = (value: string) => {
    const next = { ...values };
    for (const f of features) {
      if (f.value_type === "boolean") next[f.id] = value;
    }
    onChange(next);
  };
  const setCount = features.filter((f) => (values[f.id] ?? "") !== "").length;
  return (
    <div>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          marginBottom: 12,
        }}
      >
        <Input
          id={`${idPrefix}-search`}
          name={`${idPrefix}-search`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search features…"
          aria-label="Search features"
          style={{ flex: "1 1 180px" }}
        />
        <Button variant="secondary" size="sm" onClick={() => setAllBoolean("true")}>
          Enable all
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setAllBoolean("false")}>
          Disable all
        </Button>
        <Button variant="ghost" size="sm" onClick={() => onChange({})}>
          Clear all
        </Button>
      </div>
      <p className="sm-hint" style={{ marginBottom: 12 }}>
        Showing {visible.length} of {features.length} features · {setCount} set.
        Blank keeps the product default.
      </p>
      <div
        className="sm-form-grid"
        style={{ maxHeight: 420, overflowY: "auto", paddingRight: 4 }}
      >
        {visible.map((f) => (
          <Field
            key={f.id}
            label={f.name}
            htmlFor={`${idPrefix}-ent-${f.id}`}
            hint={`${f.feature_key} · ${f.value_type}${f.unit ? ` (${f.unit})` : ""}`}
          >
            {f.value_type === "boolean" ? (
              <Select
                id={`${idPrefix}-ent-${f.id}`}
                name={`ent-${f.feature_key}`}
                value={values[f.id] ?? ""}
                onChange={(e) => onChange({ ...values, [f.id]: e.target.value })}
              >
                <option value="">Default</option>
                <option value="true">Enabled</option>
                <option value="false">Disabled</option>
              </Select>
            ) : (
              <Select
                id={`${idPrefix}-ent-${f.id}`}
                name={`ent-${f.feature_key}`}
                value={
                  values[f.id] === "unlimited" || !values[f.id]
                    ? (values[f.id] ?? "")
                    : "number"
                }
                onChange={(e) =>
                  onChange({
                    ...values,
                    [f.id]:
                      e.target.value === "number"
                        ? values[f.id] && values[f.id] !== "unlimited"
                          ? values[f.id]!
                          : "0"
                        : e.target.value,
                  })
                }
              >
                <option value="">Default</option>
                <option value="number">Number…</option>
                <option value="unlimited">Unlimited</option>
              </Select>
            )}
            {f.value_type !== "boolean" &&
            values[f.id] &&
            values[f.id] !== "unlimited" ? (
              <Input
                id={`${idPrefix}-ent-num-${f.id}`}
                name={`ent-num-${f.feature_key}`}
                inputMode="numeric"
                value={values[f.id] ?? ""}
                onChange={(e) => onChange({ ...values, [f.id]: e.target.value })}
                aria-label={`${f.name} value`}
                style={{ marginTop: 6 }}
              />
            ) : null}
          </Field>
        ))}
      </div>
      {visible.length === 0 ? (
        <p className="sm-hint">No features match this search.</p>
      ) : null}
    </div>
  );
}

function ManualGrantDialog({ onClose }: { onClose: () => void }) {
  const [customerId, setCustomerId] = useState("");
  const [productId, setProductId] = useState("");
  const [activationLimit, setActivationLimit] = useState("1");
  const [maxDomains, setMaxDomains] = useState("");
  const [domainsText, setDomainsText] = useState("");
  const [expiresDisplay, setExpiresDisplay] = useState("");
  const [reason, setReason] = useState("");
  const [entValues, setEntValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [issuedKey, setIssuedKey] = useState<string | null>(null);
  // A-04: one key per dialog instance — a retried grant replays.
  const formKey = useIdempotencyKey();

  const featuresQuery = useAllProductFeatures(productId);
  const features = (featuresQuery.data ?? []).filter((f) => f.status === "active");

  const mutation = useAdminMutation<{ issued_license_key_once?: string | null }, Record<string, unknown>>({
    mutationFn: (body) =>
      apiRequest<{ issued_license_key_once?: string | null }>(
        "/api/v1/admin/licenses/manual-grants",
        { method: "POST", body: JSON.stringify(body), idempotencyKey: formKey },
      ),
    invalidateKeys: [listKey("licenses")],
    successTitle: "License granted",
    onSuccess: (data) => setIssuedKey(data.issued_license_key_once ?? null),
  });

  const submit = () => {
    const next: Record<string, string> = {};
    if (!customerId) next.customer_id = "Choose a customer.";
    if (!productId) next.product_id = "Choose a product.";
    const limit = Number(activationLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000)
      next.activation_limit = "Activation limit must be a whole number from 1 to 10000.";
    // Empty = product default (0039), resolved server-side; only an
    // explicit value can be bounds-checked against pre-registered here.
    const maxDomainsValue = maxDomains.trim() === "" ? null : Number(maxDomains);
    if (
      maxDomainsValue !== null &&
      (!Number.isInteger(maxDomainsValue) || maxDomainsValue < 1 || maxDomainsValue > 10000)
    )
      next.max_domains = "Max domains must be a whole number from 1 to 10000.";
    const preRegistered = domainsText.split(/[\n,]/).map((d) => d.trim()).filter(Boolean);
    if (maxDomainsValue !== null && preRegistered.length > maxDomainsValue)
      next.domains = `${preRegistered.length} domains exceed max domains (${maxDomainsValue}).`;
    const expiresIso = expiresDisplay.trim()
      ? ddmmyyyyToIso(expiresDisplay.trim())
      : null;
    if (expiresDisplay.trim() && expiresIso === null)
      next.expires_at = "Use a valid DD/MM/YYYY date, or leave empty for no expiry.";
    if (reason.trim().length < 3) next.reason = "Reason needs at least 3 characters.";
    else if (reason.trim().length > 500) next.reason = "Reason must be at most 500 characters.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setFormError(null);
    if (featuresQuery.isPending || featuresQuery.isError) {
      setFormError("Product features have not loaded yet — wait or retry before granting.");
      return;
    }
    // Complete entitlement set keyed by feature_key with the typed
    // value shape; a feature left blank is omitted (product default).
    const built = buildEntitlements(features, entValues);
    if (built.error) {
      setFormError(built.error);
      return;
    }
    const entitlements = built.entitlements;
    mutation.mutate(
      {
        customer_id: customerId,
        product_id: productId,
        activation_limit: limit,
        ...(maxDomains.trim() !== "" ? { max_domains: maxDomainsValue } : {}),
        ...(preRegistered.length > 0 ? { domains: preRegistered } : {}),
        ...(expiresIso ? { expires_at: expiresIso } : { expires_at: null }),
        reason: reason.trim(),
        entitlements,
      },
      {
        onError: (err) => setFormError(err instanceof Error ? err.message : "Request failed"),
      },
    );
  };

  return (
    <Dialog open size="md" onClose={onClose} title="Manual grant">
      {issuedKey ? (
        <div>
          <Alert variant="success">
            License granted. Copy the key now — it is shown once and is never
            stored or shown again.
          </Alert>
          <div style={{ marginTop: 16 }}>
            <Field label="License key (shown once)">
              <span className="sm-mono">
                {issuedKey}
                <CopyButton value={issuedKey} label="Copy license key" />
              </span>
            </Field>
          </div>
          <div className="sm-dialog-footer sm-dialog-footer-flush">
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
{formError ? <Alert variant="danger">{formError}</Alert> : null}
          <div className="sm-form-grid" style={{ marginTop: 16 }}>
            <Field label="Customer" required htmlFor="grant-customer" error={errors.customer_id ?? ""}>
              <SearchableSelect
                id="grant-customer"
                value={customerId}
                onChange={(v) => setCustomerId(v)}
                loadOptions={(q, signal) =>
                  loadListOptions<CustomerDto>(
                    "/api/v1/admin/customers",
                    q,
                    (c) => ({
                      value: c.id,
                      label: c.email ? `${c.name} — ${c.email}` : c.name,
                    }),
                    signal,
                  )
                }
                resolveLabel={detailLabelResolver<CustomerDto>(
                  (id) => `/api/v1/admin/customers/${id}`,
                  (c) => (c.email ? `${c.name} — ${c.email}` : c.name),
                )}
                placeholder="Type a name, email or phone…"
                ariaLabel="Customer"
              />
            </Field>
            <Field label="Product" required htmlFor="grant-product" error={errors.product_id ?? ""}>
              <SearchableSelect
                id="grant-product"
                value={productId}
                onChange={(v) => {
                  setProductId(v);
                  setEntValues({});
                }}
                loadOptions={(q, signal) =>
                  loadListOptions<ProductListItem>(
                    "/api/v1/admin/products",
                    q,
                    (p) => ({ value: p.id, label: p.name }),
                    signal,
                  )
                }
                resolveLabel={detailLabelResolver<ProductListItem>(
                  (id) => `/api/v1/admin/products/${id}`,
                  (p) => p.name,
                )}
                placeholder="Type a product name…"
                ariaLabel="Product"
              />
            </Field>
            <Field label="Activation limit" required htmlFor="grant-limit" error={errors.activation_limit ?? ""}>
              <Input
                id="grant-limit"
                name="activation_limit"
                inputMode="numeric"
                value={activationLimit}
                onChange={(e) => setActivationLimit(e.target.value)}
                aria-invalid={Boolean(errors.activation_limit) || undefined}
              />
            </Field>
            <Field label="Max domains" htmlFor="grant-max-domains" hint="Empty = product default." error={errors.max_domains ?? ""}>
              <Input
                id="grant-max-domains"
                name="max_domains"
                inputMode="numeric"
                value={maxDomains}
                onChange={(e) => setMaxDomains(e.target.value)}
                placeholder="Product default"
                aria-invalid={Boolean(errors.max_domains) || undefined}
              />
            </Field>
            <Field label="Expires (DD/MM/YYYY)" htmlFor="grant-expires" hint="Leave empty for no expiry." error={errors.expires_at ?? ""}>
              <Input
                id="grant-expires"
                name="expires_at"
                value={expiresDisplay}
                onChange={(e) => setExpiresDisplay(normalizeDateInput(e.target.value))}
                placeholder="DD/MM/YYYY"
                aria-invalid={Boolean(errors.expires_at) || undefined}
              />
            </Field>
          </div>
          <div style={{ marginTop: 16 }}>
            <Field
              label="Pre-registered domains (optional)"
              htmlFor="grant-domains"
              hint="One per line. If set, only these domains can use the licence. If empty, the first max-domains activation domains auto-register. www.example.com counts as example.com; localhost/staging dev hosts are always free."
              error={errors.domains ?? ""}
            >
              <Textarea
                id="grant-domains"
                name="domains"
                value={domainsText}
                onChange={(e) => setDomainsText(e.target.value)}
                rows={3}
                placeholder={"example.com\nshop.example.com"}
                aria-invalid={Boolean(errors.domains) || undefined}
              />
            </Field>
          </div>
          <div style={{ marginTop: 16 }}>
            <Field label="Reason" required htmlFor="grant-reason" error={errors.reason ?? ""}>
              <Textarea
                id="grant-reason"
                name="reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                rows={3}
                placeholder="Why is this license being granted manually?"
              />
            </Field>
          </div>
          {productId !== "" ? (
            <div style={{ marginTop: 16 }}>
              <h3 className="sm-card-title">Entitlements</h3>
              {featuresQuery.isPending ? (
                <p className="sm-hint">Loading all product features…</p>
              ) : featuresQuery.isError ? (
                <ErrorState
                  message={apiErrorMessage(featuresQuery.error)}
                  onRetry={() => void featuresQuery.refetch()}
                />
              ) : features.length === 0 ? (
                <p className="sm-hint">This product has no active features — the grant uses the product defaults.</p>
              ) : (
                <EntitlementEditor
                  features={features}
                  values={entValues}
                  onChange={setEntValues}
                  idPrefix="grant"
                />
              )}
            </div>
          ) : null}
          <div className="sm-dialog-footer sm-dialog-footer-flush">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="accent" loading={mutation.isPending} onClick={submit}>
              Grant license
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Validate a key — POST /api/v1/licenses/validate (public route)      */
/* The key is sent in the POST body only, never in a URL, never        */
/* stored, and never rendered. The returned entitlement token is       */
/* never rendered either.                                              */
/* ------------------------------------------------------------------ */
function ValidateKeyCard() {
  const [licenseKey, setLicenseKey] = useState("");
  const [productCode, setProductCode] = useState("");
  const [installationId, setInstallationId] = useState("");
  const [siteUrl, setSiteUrl] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{
    licenseKey?: string;
    productCode?: string;
    installationId?: string;
  }>({});
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<ValidateResult | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const errors: typeof fieldErrors = {};
    if (licenseKey.trim().length < 12) {
      errors.licenseKey = "License key must be at least 12 characters.";
    }
    if (productCode.trim().length < 2) {
      errors.productCode = "Product code is required.";
    }
    if (installationId.trim().length < 6) {
      errors.installationId = "Installation ID must be at least 6 characters.";
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setChecking(true);
    setFormError(null);
    setResult(null);
    try {
      const res = await apiRequest<ValidateResult>("/api/v1/licenses/validate", {
        method: "POST",
        body: JSON.stringify({
          license_key: licenseKey.trim(),
          product_code: productCode.trim(),
          installation_id: installationId.trim(),
          ...(siteUrl.trim() ? { site_url: siteUrl.trim() } : {}),
        }),
      });
      setResult(res);
    } catch (err) {
      setFormError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Validation failed.",
      );
    } finally {
      setChecking(false);
    }
  };

  return (
    <Card title="Validate a key">
      <form onSubmit={(e) => void onSubmit(e)} noValidate autoComplete="off">
        <Field
          label="License key"
          required
          hint="Pasted key is sent in the request body only."
          {...(fieldErrors.licenseKey ? { error: fieldErrors.licenseKey } : {})}
          htmlFor="validate-license-key"
        >
          {/* F4 (2026-11-16): Chrome ignores autoComplete="off" on a
              password field and autofills saved credentials (masked key
              + email in Installation ID on first load). "new-password"
              tells it this is not a login form; the text fields carry
              non-autofillable names so no saved identity maps onto them. */}
          <Input
            id="validate-license-key"
            name="validate-license-key"
            type="password"
            autoComplete="new-password"
            placeholder="Paste the full license key"
            value={licenseKey}
            onChange={(e) => setLicenseKey(e.target.value)}
            aria-invalid={fieldErrors.licenseKey ? true : undefined}
            disabled={checking}
          />
        </Field>
        <Field
          label="Product code"
          required
          {...(fieldErrors.productCode ? { error: fieldErrors.productCode } : {})}
          htmlFor="validate-product-code"
        >
          <Input
            id="validate-product-code"
            name="validate-product-code"
            type="text"
            autoComplete="off"
            placeholder="e.g. STACKMATE-PRO"
            value={productCode}
            onChange={(e) => setProductCode(e.target.value)}
            aria-invalid={fieldErrors.productCode ? true : undefined}
            disabled={checking}
          />
        </Field>
        <Field
          label="Installation ID"
          required
          {...(fieldErrors.installationId ? { error: fieldErrors.installationId } : {})}
          htmlFor="validate-installation-id"
        >
          <Input
            id="validate-installation-id"
            name="validate-installation-id"
            type="text"
            autoComplete="off"
            placeholder="Installation ID from the customer site"
            value={installationId}
            onChange={(e) => setInstallationId(e.target.value)}
            aria-invalid={fieldErrors.installationId ? true : undefined}
            disabled={checking}
          />
        </Field>
        <Field
          label="Site URL (optional)"
          hint="Required when the licence is locked to pre-registered domains."
          htmlFor="validate-site-url"
        >
          <Input
            id="validate-site-url"
            name="validate-site-url"
            type="text"
            autoComplete="off"
            placeholder="https://example.com"
            value={siteUrl}
            onChange={(e) => setSiteUrl(e.target.value)}
            disabled={checking}
          />
        </Field>
        {formError ? <Alert variant="danger">{formError}</Alert> : null}
        {result ? (
          <Alert variant="success">
            <span>
              Key is valid for license {result.license_number} (
              <StatusBadge status={result.license_status} />). Entitlement
              version {result.entitlement_version}
              {result.domain ? `; domain ${result.domain}` : ""}
              {result.domain_usage
                ? ` (${result.domain_usage.registered_count}/${result.domain_usage.max_domains} domains)`
                : ""}
              ; token expires{" "}
              <DateTimeCell value={result.entitlement_expires_at} />; validate
              again after <DateTimeCell value={result.next_validation_after} />.
            </span>
          </Alert>
        ) : null}
        <Button variant="accent" type="submit" loading={checking} disabled={checking}>
          Validate key
        </Button>
      </form>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* Detail                                                              */
/* ------------------------------------------------------------------ */
export function LicenseDetailSection({ id }: { id: string }) {
  const confirm = useConfirm();
  const [transferTarget, setTransferTarget] = useState<LicenseActivation | null>(null);
  const [amendOpen, setAmendOpen] = useState(false);
  const query = useAdminDetail<LicenseDetail>(
    "licenses",
    id,
    `/api/v1/admin/licenses/${id}`,
  );
  // Activations ride inside the detail response — no separate
  // list call (Hyperdrive deep-cut 2026-12-19).
  const activations = {
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    data: query.data?.activations ?? [],
  };

  // A-04: one key per section instance for each consequential POST.
  const lifecycleKey = useIdempotencyKey();
  const deactivateKey = useIdempotencyKey();
  const lifecycle = useAdminMutation<unknown, "suspend" | "resume" | "revoke">({
    mutationFn: (action) =>
      apiRequest(`/api/v1/admin/licenses/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify({ reason: `License ${action} by staff` }),
        idempotencyKey: lifecycleKey,
      }),
    invalidateKeys: [
      detailKey("licenses", id),
      listKey("licenses"),
      listKey("license-activations"),
    ],
    successTitle: "License updated",
  });

  const deactivate = useAdminMutation<unknown, string>({
    mutationFn: (activationId) =>
      apiRequest(
        `/api/v1/admin/licenses/${id}/activations/${activationId}/deactivate`,
        { method: "POST", body: JSON.stringify({}), idempotencyKey: deactivateKey },
      ),
    invalidateKeys: [
      detailKey("licenses", id),
      listKey("licenses"),
      listKey("license-activations"),
    ],
    successTitle: "Activation deactivated",
    successMessage: "One activation seat is now free.",
  });

  const askLifecycle = async (action: "suspend" | "resume" | "revoke") => {
    const bodies: Record<typeof action, string> = {
      suspend:
        "The license status becomes Suspended and the key stops validating until it is resumed.",
      resume: "The license status becomes Active and the key validates again.",
      revoke:
        "The license status becomes Revoked, the key stops validating permanently, and every active activation on this license is deactivated.",
    };
    const ok = await confirm({
      title: `${sentenceCase(action)} license?`,
      body: bodies[action],
      confirmLabel: sentenceCase(action),
      danger: action === "revoke",
      warning:
        action === "revoke"
          ? "The license status becomes Revoked, the key stops validating permanently, and every active activation on this license is deactivated."
          : undefined,
    });
    if (ok) lifecycle.mutate(action);
  };

  const askDeactivate = async (activation: LicenseActivation) => {
    const ok = await confirm({
      title: "Deactivate activation?",
      body: `This deactivates the ${activation.environment} installation at ${activation.domain_normalized ?? "unknown domain"}. The seat is freed for another installation. The installation stops validating.`,
      confirmLabel: "Deactivate",
      danger: true,
      warning: `This deactivates the ${activation.environment} installation at ${activation.domain_normalized ?? "unknown domain"}.`,
    });
    if (ok) deactivate.mutate(activation.id);
  };

  if (query.isPending) {
    return (
      <section aria-labelledby="license-detail-heading">
        <PageHeader headingId="license-detail-heading"
          breadcrumb={[{ label: "Licenses", href: "/licenses" }, { label: "…" }]}
          title="License"
        />
        <DetailSkeleton />
      </section>
    );
  }

  if (query.isError || !query.data) {
    return (
      <section aria-labelledby="license-detail-heading">
        <PageHeader headingId="license-detail-heading"
          breadcrumb={[{ label: "Licenses", href: "/licenses" }, { label: "Not found" }]}
          title="License"
        />
        <div className="sm-table-wrap">
          <ErrorState
            message={query.error instanceof Error ? query.error.message : "License not found."}
            onRetry={() => void query.refetch()}
          />
        </div>
      </section>
    );
  }

  const lic = query.data;
  const busy = lifecycle.isPending || deactivate.isPending;

  return (
    <section aria-labelledby="license-detail-heading">
      <PageHeader headingId="license-detail-heading"
        breadcrumb={[{ label: "Licenses", href: "/licenses" }, { label: lic.license_number }]}
        title={`License ${lic.license_number}`}
        help="License detail, activations, and entitlement snapshots"
        action={
          <>
            <StatusBadge status={lic.status} />
            {lic.status === "active" ? (
              <Button
                variant="secondary"
                disabled={busy}
                loading={lifecycle.isPending && lifecycle.variables === "suspend"}
                onClick={() => void askLifecycle("suspend")}
              >
                Suspend
              </Button>
            ) : null}
            {lic.status === "suspended" ? (
              <Button
                variant="accent"
                disabled={busy}
                loading={lifecycle.isPending && lifecycle.variables === "resume"}
                onClick={() => void askLifecycle("resume")}
              >
                Resume
              </Button>
            ) : null}
            {lic.status !== "revoked" && lic.status !== "expired" ? (
              <Button
                variant="danger"
                disabled={busy}
                loading={lifecycle.isPending && lifecycle.variables === "revoke"}
                onClick={() => void askLifecycle("revoke")}
              >
                Revoke
              </Button>
            ) : null}
          </>
        }
      />
      <DetailLayout
        title="License"
        facts={[
          {
            label: "License number",
            value: (
              <span className="sm-mono">
                {lic.license_number}
                <CopyButton value={lic.license_number} label="Copy license number" />
              </span>
            ),
          },
          { label: "Key hint", value: <span className="sm-mono">{lic.license_key_hint}</span> },
          {
            label: "Product",
            value: lic.product_name
              ? `${lic.product_name} (${lic.product_code ?? ""})`
              : "—",
          },
          {
            label: "Customer",
            value: lic.customer_name
              ? `${lic.customer_name}${lic.customer_email ? ` (${lic.customer_email})` : ""}`
              : "—",
          },
          {
            label: "Activations",
            value: `${lic.active_activations_count} / ${lic.activation_limit}`,
          },
          {
            label: "Domains",
            value: `${(lic.domains ?? []).length} / ${lic.max_domains ?? lic.activation_limit}`,
          },
          { label: "Valid from", value: <DateCell value={lic.valid_from} /> },
          { label: "Expires", value: lic.expires_date_display },
          { label: "Grace until", value: <DateCell value={lic.grace_until} /> },
          { label: "Issued", value: <DateCell value={lic.issued_at} /> },
        ]}
      >

        <LicenseKeyCard license={lic} onChanged={() => void query.refetch()} />

        <LicenseDomainsCard
          key={`${lic.id}-${lic.max_domains ?? lic.activation_limit}`}
          license={lic}
          onChanged={() => void query.refetch()}
        />

        <div className="sm-card">
          <h2 className="sm-card-title">Activations</h2>
          {activations.isPending ? (
            <TableSkeleton rows={3} />
          ) : activations.isError ? (
            <ErrorState
              message={apiErrorMessage(activations.error)}
              onRetry={() => void activations.refetch()}
            />
          ) : (activations.data ?? []).length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title="No activations"
              body="No installation has activated this license yet."
            />
          ) : (
            <div className="sm-table-wrap">
              <table className="sm-table">
                <thead>
                  <tr>
                    <th scope="col">Installation</th>
                    <th scope="col">Environment</th>
                    <th scope="col">Status</th>
                    <th scope="col">Activated</th>
                    <th scope="col">Last seen</th>
                    <th scope="col">Deactivated</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {(activations.data ?? []).map((a) => (
                    <tr key={a.id}>
                      <td>
                        <span className="sm-mono">
                          {a.domain_normalized ?? a.id.slice(0, 8)}
                          <CopyButton value={a.id} label="Copy activation ID" />
                        </span>
                      </td>
                      <td>{sentenceCase(a.environment)}</td>
                      <td>
                        <StatusBadge status={a.status} />
                      </td>
                      <td>
                        <DateTimeCell value={a.activated_at} />
                      </td>
                      <td>
                        <DateTimeCell value={a.last_seen_at} />
                      </td>
                      <td>
                        <DateTimeCell value={a.deactivated_at} />
                      </td>
                      <td>
                        {a.status === "active" ? (
                          <span style={{ display: "inline-flex", gap: 8 }}>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy}
                              onClick={() => setTransferTarget(a)}
                            >
                              Transfer
                            </Button>
                            <Button
                              variant="danger-ghost"
                              size="sm"
                              disabled={busy}
                              loading={deactivate.isPending && deactivate.variables === a.id}
                              onClick={() => void askDeactivate(a)}
                            >
                              Deactivate
                            </Button>
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {transferTarget ? (
          <TransferActivationDialog
            licenseId={id}
            activation={transferTarget}
            onClose={() => setTransferTarget(null)}
          />
        ) : null}
        <div className="sm-card">
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <h2 className="sm-card-title">Entitlement snapshots</h2>
            <Button variant="secondary" size="sm" onClick={() => setAmendOpen(true)}>
              Edit entitlements
            </Button>
          </div>
          {amendOpen ? (
            <AmendEntitlementsDialog
              license={lic}
              onClose={() => setAmendOpen(false)}
            />
          ) : null}
          {lic.entitlement_snapshots.length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title="No entitlement snapshots"
              body="This license has no entitlement snapshots recorded."
            />
          ) : (
            <div className="sm-table-wrap">
              <table className="sm-table">
                <thead>
                  <tr>
                    <th scope="col">Version</th>
                    <th scope="col">Source</th>
                    <th scope="col">Effective</th>
                    <th scope="col">Reason</th>
                    <th scope="col">Items</th>
                  </tr>
                </thead>
                <tbody>
                  {lic.entitlement_snapshots.map((s) => (
                    <tr key={s.id}>
                      <td className="sm-tabular">{s.version_number}</td>
                      <td>{sentenceCase(s.source_type)}</td>
                      <td>
                        <DateTimeCell value={s.effective_at} />
                      </td>
                      <td>{s.reason ?? "—"}</td>
                      <td className="sm-tabular">{s.items.length}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </DetailLayout>
    </section>
  );
}



/* ------------------------------------------------------------------ */
/* Domains card — licence domain restriction (0038). Pre-registered  */
/* domains lock the licence; otherwise first activations             */
/* auto-register up to max_domains. Compact, brand tokens (4px       */
/* radius via primitives), wraps on small screens.                   */
/* ------------------------------------------------------------------ */
function LicenseDomainsCard({
  license,
  onChanged,
}: {
  license: LicenseDetail;
  onChanged: () => void;
}) {
  const confirm = useConfirm();
  const domains = license.domains ?? [];
  const maxDomains = license.max_domains ?? license.activation_limit;
  const locked = domains.some((d) => d.source === "pre_registered");
  const autoCount = domains.filter((d) => d.source === "auto").length;
  const [newDomain, setNewDomain] = useState("");
  const [maxInput, setMaxInput] = useState(String(maxDomains));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(done);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusy(null);
    }
  };

  const add = () =>
    run(
      "add",
      async () => {
        await apiRequest(`/api/v1/admin/licenses/${license.id}/domains`, {
          method: "POST",
          body: JSON.stringify({ domain: newDomain.trim() }),
        });
        setNewDomain("");
      },
      "Domain added. The licence is now locked to its registered domains.",
    );

  const saveEdit = (domain: LicenseDomain) =>
    run(
      `edit-${domain.id}`,
      async () => {
        await apiRequest(`/api/v1/admin/licenses/${license.id}/domains/${domain.id}`, {
          method: "PATCH",
          body: JSON.stringify({ domain: editValue.trim() }),
        });
        setEditingId(null);
      },
      "Domain changed.",
    );

  const remove = async (domain: LicenseDomain) => {
    const ok = await confirm({
      title: "Remove domain?",
      body: `${domain.domain_normalized} will no longer be allowed to activate or validate with this licence. The slot is freed.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    await run(
      `remove-${domain.id}`,
      () =>
        apiRequest(`/api/v1/admin/licenses/${license.id}/domains/${domain.id}`, {
          method: "DELETE",
        }),
      "Domain removed.",
    );
  };

  const reset = async () => {
    const ok = await confirm({
      title: "Reset auto-registered domains?",
      body: `${autoCount} auto-registered domain(s) will be cleared so the next activations can register fresh domains. Pre-registered domains are kept.`,
      confirmLabel: "Reset",
      danger: true,
    });
    if (!ok) return;
    await run(
      "reset",
      () =>
        apiRequest(`/api/v1/admin/licenses/${license.id}/domains/reset`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
      "Auto-registered domains cleared.",
    );
  };

  const saveMax = () => {
    const value = Number(maxInput);
    if (!Number.isInteger(value) || value < 1 || value > 10000) {
      setError("Max domains must be a whole number from 1 to 10000.");
      return;
    }
    void run(
      "max",
      () =>
        apiRequest(`/api/v1/admin/licenses/${license.id}/domain-limit`, {
          method: "PATCH",
          body: JSON.stringify({ max_domains: value }),
        }),
      "Max domains updated.",
    );
  };

  return (
    <div className="sm-card">
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <h2 className="sm-card-title">
          Domains{" "}
          <span className="sm-tabular">
            {domains.length} / {maxDomains}
          </span>
        </h2>
        <span className={`sm-badge ${locked ? "sm-badge-warning" : "sm-badge-neutral"}`}>
          {locked ? "Locked to registered domains" : "Auto-register on activation"}
        </span>
      </div>
      <p className="sm-hint" style={{ marginTop: 4 }}>
        {locked
          ? "Only the domains below can activate or validate. Nothing auto-registers."
          : `The first ${maxDomains} activation domain(s) auto-register; the next domain is blocked.`}{" "}
        www.example.com counts as example.com. Localhost and .local/.test dev hosts are always
        free. Other subdomains (e.g. staging) count as their own domain.
      </p>
      {error ? (
        <div style={{ marginTop: 8 }}>
          <Alert variant="danger">{error}</Alert>
        </div>
      ) : null}
      {notice ? (
        <div style={{ marginTop: 8 }}>
          <Alert variant="success">{notice}</Alert>
        </div>
      ) : null}
      {domains.length === 0 ? (
        <p className="sm-hint" style={{ marginTop: 8 }}>
          No domains registered yet.
        </p>
      ) : (
        <div className="sm-table-wrap" style={{ marginTop: 8 }}>
          <table className="sm-table">
            <thead>
              <tr>
                <th scope="col">Domain</th>
                <th scope="col">Source</th>
                <th scope="col">Last seen</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {domains.map((d) => (
                <tr key={d.id}>
                  <td>
                    {editingId === d.id ? (
                      <Input
                        aria-label={`New domain for ${d.domain_normalized}`}
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        placeholder="example.com"
                      />
                    ) : (
                      <span className="sm-mono">
                        {d.domain_normalized}
                        <CopyButton value={d.domain_normalized} label="Copy domain" />
                      </span>
                    )}
                  </td>
                  <td>{d.source === "pre_registered" ? "Pre-registered" : "Auto-registered"}</td>
                  <td>
                    <DateTimeCell value={d.last_seen_at} />
                  </td>
                  <td>
                    <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8 }}>
                      {editingId === d.id ? (
                        <>
                          <Button
                            variant="accent"
                            size="sm"
                            disabled={busy !== null || editValue.trim() === ""}
                            loading={busy === `edit-${d.id}`}
                            onClick={() => void saveEdit(d)}
                          >
                            Save
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => {
                              setEditingId(d.id);
                              setEditValue(d.domain_normalized);
                            }}
                          >
                            Change
                          </Button>
                          <Button
                            variant="danger-ghost"
                            size="sm"
                            disabled={busy !== null}
                            loading={busy === `remove-${d.id}`}
                            onClick={() => void remove(d)}
                          >
                            Remove
                          </Button>
                        </>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "end",
          marginTop: 12,
        }}
      >
        <div style={{ flex: "1 1 220px", minWidth: 0 }}>
          <Field label="Add domain (locks licence)" htmlFor="license-domain-add">
            <Input
              id="license-domain-add"
              value={newDomain}
              onChange={(e) => setNewDomain(e.target.value)}
              placeholder="example.com"
            />
          </Field>
        </div>
        <Button
          variant="accent"
          disabled={busy !== null || newDomain.trim() === ""}
          loading={busy === "add"}
          onClick={() => void add()}
        >
          Add domain
        </Button>
        <Button
          variant="secondary"
          disabled={busy !== null || autoCount === 0}
          loading={busy === "reset"}
          onClick={() => void reset()}
        >
          Reset auto-registered
        </Button>
      </div>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "end",
          marginTop: 8,
        }}
      >
        <div style={{ flex: "0 1 160px", minWidth: 0 }}>
          <Field
            label="Max domains (licence override)"
            hint="Overrides package/product defaults for this licence."
            htmlFor="license-domain-max"
          >
            <Input
              id="license-domain-max"
              inputMode="numeric"
              value={maxInput}
              onChange={(e) => setMaxInput(e.target.value)}
            />
          </Field>
        </div>
        <Button
          variant="secondary"
          disabled={busy !== null || maxInput.trim() === String(maxDomains)}
          loading={busy === "max"}
          onClick={saveMax}
        >
          Save max
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Licence key card — masked, Show/Hide, Copy previous, Regenerate.   */
/* Plaintext only from reveal/regenerate responses (audited server-   */
/* side); legacy hashed-only keys are not copyable until regenerated. */
/* ------------------------------------------------------------------ */
function LicenseKeyCard({
  license,
  onChanged,
}: {
  license: LicenseDetail;
  onChanged: () => void;
}) {
  const confirm = useConfirm();
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState<"reveal" | "copy" | "regenerate" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const recoverable = Boolean(license.license_key_recoverable) || revealedKey !== null;
  const revoked = license.status === "revoked";

  const reveal = async (): Promise<string> => {
    if (revealedKey) return revealedKey;
    const data = await apiRequest<{ license_key: string }>(
      `/api/v1/admin/licenses/${license.id}/reveal-key`,
      { method: "POST", body: JSON.stringify({}) },
    );
    setRevealedKey(data.license_key);
    return data.license_key;
  };

  const onShowHide = async () => {
    setError(null);
    setNotice(null);
    if (shown) {
      setShown(false);
      return;
    }
    setBusy("reveal");
    try {
      await reveal();
      setShown(true);
      onChanged();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const onCopy = async () => {
    setError(null);
    setNotice(null);
    setBusy("copy");
    try {
      const key = await reveal();
      try {
        await copyText(key);
        setNotice("Licence key copied. Share it with the client through a secure channel.");
      } catch (clipErr) {
        if (!(clipErr instanceof ClipboardUnavailableError)) throw clipErr;
        // Clipboard hung/denied (live 2026-12-18): never spin — show
        // the key so it can be copied manually.
        setShown(true);
        setNotice("Clipboard unavailable in this browser — the key is shown above, copy it manually.");
      }
      onChanged();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const onRegenerate = async () => {
    const ok = await confirm({
      title: "Regenerate licence key?",
      body: "A new key is issued for this same licence and customer. The old key stops working immediately for new activations. Existing activations stay active and keep validating; only new activations need the new key. The new key can be shown and copied from here afterwards.",
      confirmLabel: "Regenerate key",
      danger: true,
      warning: "The old key will stop working immediately. Make sure the client receives the new key.",
    });
    if (!ok) return;
    setError(null);
    setNotice(null);
    setBusy("regenerate");
    try {
      const data = await apiRequest<{ issued_license_key_once: string }>(
        `/api/v1/admin/licenses/${license.id}/regenerate-key`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setRevealedKey(data.issued_license_key_once);
      setShown(true);
      setNotice("New key generated. Copy it now and send it to the client; the old key no longer works.");
      onChanged();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="sm-card">
      <h2 className="sm-card-title">Licence key</h2>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
        }}
      >
        <span
          className="sm-mono"
          style={{ wordBreak: "break-all", flex: "1 1 220px", minWidth: 0 }}
          aria-label={shown && revealedKey ? "Licence key shown" : "Licence key masked"}
        >
          {shown && revealedKey ? revealedKey : license.license_key_hint}
        </span>
        {shown && revealedKey ? (
          <CopyButton value={revealedKey} label="Copy licence key" />
        ) : null}
      </div>
      {!recoverable ? (
        <Alert variant="warning">
          This key was issued before recoverable storage, so it cannot be shown or
          copied. Regenerate once — the new key stays copyable from here.
        </Alert>
      ) : null}
      {error ? <Alert variant="danger">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
        <Button
          variant="secondary"
          size="sm"
          disabled={!recoverable || busy !== null}
          loading={busy === "reveal"}
          onClick={() => void onShowHide()}
        >
          {shown ? <EyeOff size={16} /> : <Eye size={16} />}
          {shown ? "Hide" : "Show"}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={!recoverable || busy !== null}
          loading={busy === "copy"}
          onClick={() => void onCopy()}
        >
          <Copy size={16} />
          Copy key
        </Button>
        <Button
          variant="danger-ghost"
          size="sm"
          disabled={revoked || busy !== null}
          loading={busy === "regenerate"}
          onClick={() => void onRegenerate()}
        >
          <RefreshCw size={16} />
          Regenerate
        </Button>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 8 }}>
        <span>
          Last regenerated:{" "}
          {license.license_key_regenerated_at ? (
            <DateTimeCell value={license.license_key_regenerated_at} />
          ) : (
            "Never"
          )}
        </span>
        <span>
          Last revealed:{" "}
          {license.license_key_last_revealed_at ? (
            <DateTimeCell value={license.license_key_last_revealed_at} />
          ) : (
            "Never"
          )}
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Amend entitlements — POST .../entitlement-snapshots                */
/* Appends a NEW complete snapshot (admin_adjustment); previous       */
/* snapshots are immutable. The editor is prefilled from the current */
/* snapshot and loads every product feature (paged, not first 100).  */
/* ------------------------------------------------------------------ */
function AmendEntitlementsDialog({
  license,
  onClose,
}: {
  license: LicenseDetail;
  onClose: () => void;
}) {
  const featuresQuery = useAllProductFeatures(license.product_id);
  const features = (featuresQuery.data ?? []).filter((f) => f.status === "active");
  const current =
    license.entitlement_snapshots.find(
      (snap) => snap.id === license.current_entitlement_snapshot_id,
    ) ??
    [...license.entitlement_snapshots].sort(
      (a, b) => b.version_number - a.version_number,
    )[0];
  const [values, setValues] = useState<EntitlementDraftValues | null>(null);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const formKey = useIdempotencyKey();
  // Prefill once features arrive (draft keyed by feature id).
  const draft =
    values ?? (featuresQuery.data ? draftFromSnapshot(features, current?.items ?? []) : {});

  const mutation = useAdminMutation<unknown, Record<string, unknown>>({
    mutationFn: (body) =>
      apiRequest(`/api/v1/admin/licenses/${license.id}/entitlement-snapshots`, {
        method: "POST",
        body: JSON.stringify(body),
        idempotencyKey: formKey,
      }),
    invalidateKeys: [detailKey("licenses", license.id), listKey("licenses")],
    successTitle: "Entitlements updated",
    successMessage: "A new entitlement snapshot is now current.",
    onSuccess: onClose,
  });

  const submit = () => {
    const next: Record<string, string> = {};
    if (reason.trim().length < 3) next.reason = "Reason needs at least 3 characters.";
    else if (reason.trim().length > 500)
      next.reason = "Reason must be at most 500 characters.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    if (featuresQuery.isPending || featuresQuery.isError) {
      setFormError("Product features have not loaded yet — wait or retry before saving.");
      return;
    }
    const built = buildEntitlements(features, draft);
    if (built.error) {
      setFormError(built.error);
      return;
    }
    setFormError(null);
    mutation.mutate(
      { reason: reason.trim(), entitlements: built.entitlements },
      {
        onError: (err) =>
          setFormError(err instanceof Error ? err.message : "Request failed"),
      },
    );
  };

  return (
    <Dialog open size="md" onClose={onClose} title="Edit entitlements">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Alert variant="warning">
          Saving creates a new complete entitlement snapshot
          {current ? ` (current: version ${current.version_number}, ${current.items.length} items)` : ""}.
          Features left blank are removed from the snapshot and fall back to
          the product default.
        </Alert>
        {formError ? (
          <div style={{ marginTop: 16 }}>
            <Alert variant="danger">{formError}</Alert>
          </div>
        ) : null}
        <div style={{ marginTop: 16 }}>
          {featuresQuery.isPending ? (
            <p className="sm-hint">Loading all product features…</p>
          ) : featuresQuery.isError ? (
            <ErrorState
              message={apiErrorMessage(featuresQuery.error)}
              onRetry={() => void featuresQuery.refetch()}
            />
          ) : features.length === 0 ? (
            <p className="sm-hint">This product has no active features.</p>
          ) : (
            <EntitlementEditor
              features={features}
              values={draft}
              onChange={setValues}
              idPrefix="amend"
            />
          )}
        </div>
        <div style={{ marginTop: 16 }}>
          <Field label="Reason" required htmlFor="amend-reason" error={errors.reason ?? ""}>
            <Textarea
              id="amend-reason"
              name="reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Why are these entitlements changing?"
            />
          </Field>
        </div>
        <div className="sm-dialog-footer sm-dialog-footer-flush">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="accent"
            loading={mutation.isPending}
            disabled={featuresQuery.isPending || featuresQuery.isError}
            onClick={submit}
          >
            Save new snapshot
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Transfer activation — POST .../activations/:id/transfer (E-03)      */
/* Body shape is the assumed { new_installation_id,                    */
/* new_domain_normalized, reason } — no spec/docs body shape exists;   */
/* the API worker aligns the endpoint to this shape.                   */
/* ------------------------------------------------------------------ */
function TransferActivationDialog({
  licenseId,
  activation,
  onClose,
}: {
  licenseId: string;
  activation: LicenseActivation;
  onClose: () => void;
}) {
  const [installationId, setInstallationId] = useState("");
  const [domain, setDomain] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  // A-04: one key per dialog instance — a retried transfer replays.
  const formKey = useIdempotencyKey();

  const mutation = useAdminMutation<unknown, Record<string, unknown>>({
    mutationFn: (body) =>
      apiRequest(
        `/api/v1/admin/licenses/${licenseId}/activations/${activation.id}/transfer`,
        { method: "POST", body: JSON.stringify(body), idempotencyKey: formKey },
      ),
    invalidateKeys: [
      detailKey("licenses", licenseId),
      listKey("licenses"),
      listKey("license-activations"),
    ],
    successTitle: "Activation transferred",
    successMessage: "The seat now belongs to the new installation.",
    onSuccess: onClose,
  });

  const submit = () => {
    const next: Record<string, string> = {};
    if (installationId.trim().length < 6)
      next.new_installation_id = "New installation ID needs at least 6 characters.";
    else if (installationId.trim().length > 200)
      next.new_installation_id = "New installation ID must be at most 200 characters.";
    if (!domain.trim()) next.new_domain_normalized = "New domain is required.";
    else if (domain.trim().length > 253)
      next.new_domain_normalized = "New domain must be at most 253 characters.";
    if (reason.trim().length < 3) next.reason = "Reason needs at least 3 characters.";
    else if (reason.trim().length > 500)
      next.reason = "Reason must be at most 500 characters.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setFormError(null);
    mutation.mutate(
      {
        new_installation_id: installationId.trim(),
        new_domain_normalized: domain.trim().toLowerCase(),
        reason: reason.trim(),
      },
      {
        onError: (err) => setFormError(err instanceof Error ? err.message : "Request failed"),
      },
    );
  };

  return (
    <Dialog open size="md" onClose={onClose} title="Transfer activation">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Alert variant="warning">
          The {activation.environment} installation
          {activation.domain_normalized ? ` at ${activation.domain_normalized}` : ""} stops
          validating and the seat moves to the new installation.
        </Alert>
        {formError ? (
          <div style={{ marginTop: 16 }}>
            <Alert variant="danger">{formError}</Alert>
          </div>
        ) : null}
        <div className="sm-form-grid" style={{ marginTop: 16 }}>
          <Field label="New installation ID" required htmlFor="transfer-installation" error={errors.new_installation_id ?? ""}>
            <Input
              id="transfer-installation"
              name="new_installation_id"
              value={installationId}
              onChange={(e) => setInstallationId(e.target.value)}
              maxLength={200}
              placeholder="e.g. site-installation-42"
              aria-invalid={Boolean(errors.new_installation_id) || undefined}
            />
          </Field>
          <Field label="New domain" required htmlFor="transfer-domain" error={errors.new_domain_normalized ?? ""}>
            <Input
              id="transfer-domain"
              name="new_domain_normalized"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              maxLength={253}
              placeholder="e.g. example.com"
              aria-invalid={Boolean(errors.new_domain_normalized) || undefined}
            />
          </Field>
        </div>
        <div style={{ marginTop: 16 }}>
          <Field label="Reason" required htmlFor="transfer-reason" error={errors.reason ?? ""}>
            <Textarea
              id="transfer-reason"
              name="reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder="Why is this activation moving?"
            />
          </Field>
        </div>
        <div className="sm-dialog-footer sm-dialog-footer-flush">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="accent" loading={mutation.isPending} onClick={submit}>
            Transfer activation
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
