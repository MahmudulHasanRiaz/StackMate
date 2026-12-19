/**
 * Dashboard stream consumer (streaming + skeleton round, 2026-12-08).
 *
 * One fetch of `GET /api/v1/admin/analytics/dashboard-stream` replaces
 * the two parallel `useQuery`s (overview + dashboard charts): the
 * server pays the store load once and streams NDJSON events
 * `totals` → `series` → `panels`. Each event is applied to local
 * state AND to the query client's cache under the legacy queries'
 * keys, so the dashboard sections render as events arrive and a
 * remount reuses the streamed data.
 *
 * Fallback: on ANY stream failure (network, non-2xx, timeout,
 * malformed NDJSON) the hook reports `fallback` and the caller
 * enables the two existing endpoint queries — a streaming failure
 * never breaks the dashboard. The failed stream's partial cache
 * entries are invalidated first, so the fallback queries refetch
 * instead of serving a half-streamed overview.
 *
 * Timeout: one 30s bound for the WHOLE stream (the SPA's 30s client
 * bound, api-client.ts), not per chunk — the timer starts when the
 * fetch starts and is cleared when the reader finishes. Abort on
 * unmount cancels the reader without triggering fallback.
 */
import { useEffect, useRef, useState } from "react";
import { ApiClientError, API_REQUEST_TIMEOUT_MS } from "./api-client";
import { queryClient } from "./query";

export type DashboardStreamStatus = "streaming" | "ready" | "fallback";

export interface DashboardStreamEvent {
  event: "totals" | "series" | "panels" | string;
  data: unknown;
}

/**
 * Read an NDJSON response body event by event, invoking `onEvent`
 * for each complete line as it arrives. Pure reader — no React —
 * so the progressive delivery is testable without a DOM.
 */
export async function consumeNdjsonStream(
  res: Response,
  onEvent: (event: DashboardStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  if (!res.body) {
    throw new ApiClientError("STREAM_ERROR", "The dashboard stream had no body.", "unknown", 0);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          onEvent(JSON.parse(line) as DashboardStreamEvent);
        }
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      onEvent(JSON.parse(buffer) as DashboardStreamEvent);
    }
  } finally {
    reader.releaseLock();
  }
}

export function useDashboardStream<TOverview extends { panels?: unknown }, TCharts extends object>({
  url,
  overviewKey,
  chartsKey,
}: {
  /** Stream URL with the same from/to + filter params as the two legacy queries. */
  url: string;
  /** The legacy overview query's key — streamed totals/panels land here. */
  overviewKey: readonly unknown[];
  /** The legacy charts query's key — the streamed series lands here. */
  chartsKey: readonly unknown[];
}): {
  overview: TOverview | null;
  charts: TCharts | null;
  status: DashboardStreamStatus;
  error: Error | null;
} {
  const [overview, setOverview] = useState<TOverview | null>(
    () => (queryClient.getQueryData<TOverview>(overviewKey) ?? null),
  );
  const [charts, setCharts] = useState<TCharts | null>(
    () => (queryClient.getQueryData<TCharts>(chartsKey) ?? null),
  );
  const [status, setStatus] = useState<DashboardStreamStatus>("streaming");
  const [error, setError] = useState<Error | null>(null);
  // The panels event can only merge into an overview that exists;
  // when it arrives first (never in practice — the server emits
  // totals first) hold it until the totals event lands.
  const pendingPanelsRef = useRef<unknown>(null);

  useEffect(() => {
    // Hyperdrive deep-cut (2026-12-19): respect the same 30s
    // freshness contract as every other SPA query (lib/query.ts
    // staleTime). A remount / range-return within 30s of the last
    // stream reuses the cached overview+charts instead of paying a
    // fresh 5-statement stream fetch. Query invalidation elsewhere
    // (mutations) sets isInvalidated, so invalidated data still
    // refetches immediately.
    const overviewState = queryClient.getQueryState(overviewKey);
    const chartsState = queryClient.getQueryState(chartsKey);
    const fresh = (s: typeof overviewState) =>
      s?.data !== undefined &&
      !s.isInvalidated &&
      Date.now() - s.dataUpdatedAt < 30_000;
    if (fresh(overviewState) && fresh(chartsState)) {
      setOverview(queryClient.getQueryData<TOverview>(overviewKey) ?? null);
      setCharts(queryClient.getQueryData<TCharts>(chartsKey) ?? null);
      setStatus("ready");
      setError(null);
      return;
    }
    setStatus("streaming");
    setError(null);
    const controller = new AbortController();
    // HIGH1: distinguish timeout abort from unmount abort — the old
    // catch returned on ANY abort, so a timeout never fell back and
    // the dashboard hung in "streaming" forever.
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("dashboard stream timed out"));
    }, API_REQUEST_TIMEOUT_MS);
    let cancelled = false;
    let sawTotals = false;

    const applyEvent = (evt: DashboardStreamEvent) => {
      if (evt.event === "totals") {
        sawTotals = true;
        const data = evt.data as Record<string, unknown>;
        const merged = {
          ...(pendingPanelsRef.current !== null
            ? { panels: pendingPanelsRef.current }
            : {}),
          ...data,
        } as TOverview;
        pendingPanelsRef.current = null;
        setOverview((prev) => {
          // Keep the previous range's panels until the new panels
          // event arrives — keepPreviousData behaviour, no flash.
          const next = { ...(prev ?? {}), ...merged } as TOverview;
          queryClient.setQueryData(overviewKey, next);
          return next;
        });
      } else if (evt.event === "series") {
        const data = evt.data as TCharts;
        queryClient.setQueryData(chartsKey, data);
        setCharts(data);
      } else if (evt.event === "panels") {
        setOverview((prev) => {
          if (!prev) {
            pendingPanelsRef.current = evt.data;
            return prev;
          }
          const next = { ...prev, panels: evt.data } as TOverview;
          queryClient.setQueryData(overviewKey, next);
          return next;
        });
      }
      // Unknown future events are ignored (forward-compatible).
    };

    void (async () => {
      try {
        const res = await fetch(url, {
          credentials: "include",
          signal: controller.signal,
        });
        if (!res.ok) {
          const json = (await res.json().catch(() => null)) as {
            error?: { code: string; message: string; request_id: string };
          } | null;
          const err = json?.error;
          throw new ApiClientError(
            err?.code ?? "HTTP_ERROR",
            err?.message ?? `Request failed with status ${res.status}`,
            err?.request_id ?? "unknown",
            res.status,
          );
        }
        if (!res.headers.get("Content-Type")?.includes("application/x-ndjson")) {
          throw new ApiClientError(
            "STREAM_ERROR",
            "The dashboard stream did not return NDJSON.",
            "unknown",
            0,
          );
        }
        await consumeNdjsonStream(res, applyEvent, controller.signal);
        if (timedOut) {
          throw new ApiClientError(
            "STREAM_TIMEOUT",
            "The dashboard stream timed out.",
            "unknown",
            0,
          );
        }
        if (controller.signal.aborted) return;
        window.clearTimeout(timer);
        // A stream that ends without a totals event is a protocol
        // violation, not an empty dashboard — fall back instead.
        if (!sawTotals) {
          throw new ApiClientError(
            "STREAM_ERROR",
            "The dashboard stream ended without totals.",
            "unknown",
            0,
          );
        }
        if (!cancelled) setStatus("ready");
      } catch (err) {
        window.clearTimeout(timer);
        if (cancelled) return;
        if (controller.signal.aborted && !timedOut) return;
        const failure = timedOut
          ? new ApiClientError("STREAM_TIMEOUT", "The dashboard stream timed out.", "unknown", 0)
          : err;
        // Invalidate any half-streamed cache entries so the fallback
        // queries refetch instead of serving partial data as fresh.
        void queryClient.invalidateQueries({ queryKey: overviewKey });
        void queryClient.invalidateQueries({ queryKey: chartsKey });
        if (!cancelled) {
          setError(failure instanceof Error ? failure : new Error("Dashboard stream failed"));
          setStatus("fallback");
        }
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url]); // eslint-disable-line react-hooks/exhaustive-deps — keys derive from the URL

  return { overview, charts, status, error };
}
