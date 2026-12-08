/**
 * TanStack Query client (design spec §12.2).
 *
 * One client for the whole admin SPA. Server state is never duplicated
 * into useState: sections read through useQuery with stable keys and
 * cancel stale requests on unmount / key change (default Query
 * behaviour). Mutations invalidate the affected keys.
 */
import { QueryClient } from "@tanstack/react-query";
import { ApiClientError } from "./api-client";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      // D-07: never retry 4xx (401/403/404/422 fire once, like the
      // session check in router.tsx) — only transient failures retry.
      // Two retries with backoff (live 2026-12-08): first-load 500s
      // from a stale pooled connection / database wake window
      // outlasted a single immediate retry — manual Retry seconds
      // later succeeded. Same protection sign-in already had.
      retry: (failureCount, error) =>
        !(error instanceof ApiClientError && error.statusCode >= 400 && error.statusCode < 500) &&
        failureCount < 2,
      retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 5000),
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: 0,
    },
  },
});

/** Stable key factory — one key per list so invalidation is exact. */
export const listKey = (section: string) => ["admin", section, "list"] as const;
export const detailKey = (section: string, id: string) =>
  ["admin", section, "detail", id] as const;
