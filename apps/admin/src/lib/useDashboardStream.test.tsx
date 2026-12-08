// @vitest-environment jsdom
/**
 * useDashboardStream — SPA hook test (streaming + skeleton round).
 *
 * A mocked streaming fetch delivers NDJSON events one at a time; the
 * probe component renders the hook's state, so the test asserts
 * progressive delivery directly: totals render BEFORE the panels
 * event arrives, and the fallback path engages on any stream error.
 *
 * Rendering uses react-dom/client + `act` from React 19 (no
 * @testing-library dependency). The hook reads the shared
 * queryClient from lib/query — cleared between tests.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useDashboardStream } from "./useDashboardStream";
import { queryClient } from "./query";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type Overview = {
  total_customers: number;
  verified_revenue_minor: number | null;
  panels?: { recent_orders: Array<{ id: string }> } | null;
};
type Charts = { revenue_series: Array<{ day: string }> };

const OVERVIEW_KEY = ["admin", "overview", "30d"] as const;
const CHARTS_KEY = ["admin", "dashboard-charts", "30d", null, null, null, null] as const;
const URL = "/api/v1/admin/analytics/dashboard-stream?from=2026-11-01&to=2026-11-30";

let latest: {
  overview: Overview | null;
  charts: Charts | null;
  status: string;
  error: Error | null;
} | null = null;

function Probe() {
  const result = useDashboardStream<Overview, Charts>({
    url: URL,
    overviewKey: OVERVIEW_KEY,
    chartsKey: CHARTS_KEY,
  });
  latest = result;
  return null;
}

/** A fetch mock whose stream the test drives line by line. */
function mockStreamingFetch() {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const fetchMock = vi.fn(async (input: unknown) => {
    void input;
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const enc = new TextEncoder();
  return {
    fetchMock,
    pushLine: (obj: unknown) => {
      controller!.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
    },
    pushRaw: (text: string) => {
      controller!.enqueue(enc.encode(text));
    },
    close: () => controller!.close(),
  };
}

describe("useDashboardStream", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    queryClient.clear();
    latest = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("applies events incrementally: totals render before panels arrive", async () => {
    const stream = mockStreamingFetch();
    await act(async () => {
      root!.render(<Probe />);
    });
    expect(stream.fetchMock).toHaveBeenCalledTimes(1);
    expect(stream.fetchMock.mock.calls[0]![0]).toBe(URL);
    expect(latest?.status).toBe("streaming");
    expect(latest?.overview).toBeNull();

    // Totals arrive first — the KPI numbers render now.
    await act(async () => {
      stream.pushLine({
        event: "totals",
        data: { total_customers: 7, verified_revenue_minor: 100000 },
      });
    });
    expect(latest?.overview?.total_customers).toBe(7);
    expect(latest?.overview?.verified_revenue_minor).toBe(100000);
    // Panels have NOT arrived yet — nothing about them renders.
    expect(latest?.overview?.panels).toBeUndefined();
    expect(latest?.charts).toBeNull();

    // Series next — charts render while panels are still in flight.
    await act(async () => {
      stream.pushLine({
        event: "series",
        data: { revenue_series: [{ day: "2026-11-03" }] },
      });
    });
    expect(latest?.charts?.revenue_series).toHaveLength(1);
    expect(latest?.overview?.panels).toBeUndefined();

    // Panels last — only now does the overview carry them.
    await act(async () => {
      stream.pushLine({
        event: "panels",
        data: { recent_orders: [{ id: "o1" }] },
      });
      stream.close();
    });
    expect(latest?.overview?.panels).toEqual({ recent_orders: [{ id: "o1" }] });
    expect(latest?.overview?.total_customers).toBe(7);
    expect(latest?.status).toBe("ready");

    // The events also landed in the query cache under the legacy keys.
    expect(queryClient.getQueryData(OVERVIEW_KEY)).toEqual(
      expect.objectContaining({ total_customers: 7 }),
    );
    expect(queryClient.getQueryData(CHARTS_KEY)).toEqual(
      expect.objectContaining({ revenue_series: [{ day: "2026-11-03" }] }),
    );
  });

  it("falls back on a non-2xx stream response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "X", message: "boom" } }), { status: 500 })),
    );
    await act(async () => {
      root!.render(<Probe />);
    });
    expect(latest?.status).toBe("fallback");
    expect(latest?.error).toBeInstanceOf(Error);
  });

  it("falls back on malformed NDJSON mid-stream, keeping the totals already applied", async () => {
    const stream = mockStreamingFetch();
    await act(async () => {
      root!.render(<Probe />);
    });
    await act(async () => {
      stream.pushLine({
        event: "totals",
        data: { total_customers: 7, verified_revenue_minor: 100000 },
      });
    });
    expect(latest?.overview?.total_customers).toBe(7);
    await act(async () => {
      stream.pushRaw("this is not json\n");
    });
    expect(latest?.status).toBe("fallback");
    // The totals already applied stay visible while the fallback runs.
    expect(latest?.overview?.total_customers).toBe(7);
  });

  it("falls back when a never-completing stream times out (HIGH1)", async () => {
    vi.useFakeTimers();
    try {
      const stream = mockStreamingFetch();
      // Abort-aware fetch: timeout abort rejects like a real fetch.
      vi.stubGlobal("fetch", vi.fn((_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")));
        })));
      void stream;
      await act(async () => { root!.render(<Probe />); });
      expect(latest?.status).toBe("streaming");
      await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
      expect(latest?.status).toBe("fallback");
      expect(latest?.error).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back when the stream ends without a totals event", async () => {
    const stream = mockStreamingFetch();
    await act(async () => {
      root!.render(<Probe />);
    });
    await act(async () => {
      stream.pushLine({ event: "series", data: { revenue_series: [] } });
      stream.close();
    });
    expect(latest?.status).toBe("fallback");
  });
});
