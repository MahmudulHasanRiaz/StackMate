/**
 * Jobs / Runs — scheduled-job visibility (E-21, PRD §22).
 *
 * Route (registered in router.tsx, Administration group): /jobs
 *
 * Endpoint (pinned route — the API worker implements it in parallel):
 *   GET /api/v1/admin/jobs?page=&limit=
 *
 * The every-minute cron runs the outbox drain + renewal/expiry sweep,
 * but no admin page listed scheduled jobs or their runs before this
 * view. The DTO shape below is defensive on purpose: rows carry the
 * fields the endpoint documents, and anything the server does not
 * send yet renders as "—" instead of breaking the table. A 404 means
 * the endpoint is not live yet — the page says so plainly instead of
 * showing a bare error.
 */
import { useMemo } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { ListTableColumnDef } from "../lib/section-kit";
import { CalendarClock } from "lucide-react";
import { ApiClientError } from "../lib/api-client";
import {
  ListTable,
  PageHeader,
  parseListSearch,
  useAdminList,
} from "../lib/section-kit";
import { Alert, DateTimeCell, StatusBadge } from "../components/primitives";

export interface ScheduledJob {
  id: string;
  job_key: string;
  started_at: string | null;
  finished_at: string | null;
  status: string | null;
  summary: Record<string, unknown> | null;
  error: string | null;
}

export function JobsSection() {
  const rawSearch = useSearch({ strict: false }) as unknown as Record<string, unknown>;
  const search = parseListSearch(rawSearch);
  const navigate = useNavigate();
  const setSearch = (patch: Record<string, string | number | undefined>) => {
    const next: Record<string, unknown> = {
      q: search.q,
      page: search.page,
      pageSize: search.pageSize,
    };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    void navigate({ to: "/jobs", search: next } as never);
  };
  const query = useAdminList<ScheduledJob>("jobs", "/api/v1/admin/jobs", {
    q: search.q,
    page: search.page,
    pageSize: search.pageSize,
  });

  const notLive =
    query.isError &&
    query.error instanceof ApiClientError &&
    query.error.statusCode === 404;

  const columns: ListTableColumnDef<ScheduledJob, unknown>[] = useMemo(
    () => [
      {
        accessorKey: "job_key",
        header: "Job",
        cell: ({ row }) => <strong>{row.original.job_key}</strong>,
      },
      {
        accessorKey: "started_at",
        header: "Started",
        cell: ({ row }) => <DateTimeCell value={row.original.started_at} />,
      },
      {
        accessorKey: "finished_at",
        header: "Finished",
        cell: ({ row }) => <DateTimeCell value={row.original.finished_at} />,
      },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) =>
          row.original.status ? <StatusBadge status={row.original.status} /> : "—",
      },
      {
        accessorKey: "summary",
        header: "Summary",
        cell: ({ row }) => {
          const summary = row.original.summary;
          if (!summary) return "—";
          const bits = Object.entries(summary)
            .filter(([, v]) => typeof v === "number" || typeof v === "boolean")
            .map(([k, v]) => `${k} ${String(v)}`);
          return bits.length > 0 ? <span className="sm-hint">{bits.join(" · ")}</span> : "—";
        },
      },
      {
        accessorKey: "error",
        header: "Error",
        cell: ({ row }) => row.original.error ?? "—",
      },
    ],
    [],
  );

  return (
    <section aria-labelledby="jobs-heading">
      <PageHeader headingId="jobs-heading"
        breadcrumb={[{ label: "Administration" }, { label: "Scheduled Jobs" }]}
        title="Scheduled Jobs"
        help="Background jobs (outbox drain, renewal sweep) and their runs — failed-job inspection lives here, not hidden in the cron"
      />
      {notLive ? (
        <Alert variant="warning">
          The jobs endpoint returned 404 — scheduled-job runs are unavailable. The cron itself keeps running.
        </Alert>
      ) : null}
      <ListTable<ScheduledJob>
        columns={columns}
        data={query.data}
        serverSearch
        serverPagination
        refreshSection="jobs"
        total={query.total}
        search={search.q ?? ""}
        onSearchChange={(q) => setSearch({ q: q || undefined, page: 1 })}
        page={search.page ?? 1}
        onPageChange={(page) => setSearch({ page })}
        pageSize={search.pageSize ?? 25}
        onPageSizeChange={(pageSize) => setSearch({ pageSize, page: 1 })}
        isLoading={query.isPending}
        isError={query.isError && !notLive}
        error={query.error}
        onRetry={() => void query.refetch()}
        emptyIcon={CalendarClock}
        emptyTitle="No scheduled jobs"
        emptyBody="No scheduled jobs are registered."
        getRowId={(row) => row.id}
      />
    </section>
  );
}
