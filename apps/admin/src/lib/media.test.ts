/**
 * fetchMediaList URL building — picker regression (2026-12-17):
 * "All folders" (folder undefined) must OMIT the folder param; the
 * old picker sent folder="" (root-only) and folder files vanished.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const apiRequest = vi.fn(async (_url: string) => ({ items: [], total: 0, limit: 36, offset: 0 }));
vi.mock("./api-client", () => ({
  apiRequest: (url: string) => apiRequest(url),
  ApiClientError: class ApiClientError extends Error {},
}));

import { fetchMediaList, fitDimensions } from "./media";

describe("fetchMediaList", () => {
  beforeEach(() => apiRequest.mockClear());

  it("omits folder for all-folders, sends folder= for root only", async () => {
    await fetchMediaList({ mimes: ["image/png", "image/svg+xml"], limit: 36, offset: 0 });
    let url = apiRequest.mock.calls[0]![0];
    expect(url).not.toContain("folder=");
    expect(url).toContain("mime=image%2Fpng%2Cimage%2Fsvg%2Bxml");

    await fetchMediaList({ folder: "", limit: 36 });
    url = apiRequest.mock.calls[1]![0];
    expect(url).toContain("folder=&");

    await fetchMediaList({ folder: "logos", sort: "name" });
    url = apiRequest.mock.calls[2]![0];
    expect(url).toContain("folder=logos");
    expect(url).toContain("sort=name");
  });
});

describe("fitDimensions (favicon PNG conversion)", () => {
  it("shrinks 1200x1200 logo to 512, never upscales", () => {
    expect(fitDimensions(1200, 1200, 512)).toEqual({ width: 512, height: 512 });
    expect(fitDimensions(1200, 600, 512)).toEqual({ width: 512, height: 256 });
    expect(fitDimensions(64, 64, 512)).toEqual({ width: 64, height: 64 });
  });
});
