import { describe, expect, it } from "vitest";
import {
  buildEntitlements,
  draftFromSnapshot,
  loadAllProductFeatures,
} from "./license-entitlements";
import type { FeatureDto } from "../sections/features";

function feature(i: number, valueType: FeatureDto["value_type"] = "boolean"): FeatureDto {
  return {
    id: `f${i}`,
    product_id: "p1",
    feature_key: `feature_${i}`,
    name: `Feature ${i}`,
    description: null,
    value_type: valueType,
    unit: null,
    default_value: null,
    status: "active",
    created_at: "2026-12-17T00:00:00.000Z",
    updated_at: "2026-12-17T00:00:00.000Z",
  };
}

describe("loadAllProductFeatures", () => {
  it("pages past the 100 limit cap and returns all 118 features", async () => {
    const all = Array.from({ length: 118 }, (_, i) => feature(i + 1));
    const paths: string[] = [];
    const request = async <T>(path: string): Promise<T> => {
      paths.push(path);
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      return {
        items: all.slice((page - 1) * 100, page * 100),
        total: all.length,
      } as T;
    };
    const loaded = await loadAllProductFeatures("p1", request);
    expect(loaded).toHaveLength(118);
    expect(loaded[117]?.feature_key).toBe("feature_118");
    expect(paths).toEqual([
      "/api/v1/admin/products/p1/features?limit=100&page=1",
      "/api/v1/admin/products/p1/features?limit=100&page=2",
    ]);
  });

  it("stops after one page when fewer than the page size return", async () => {
    let calls = 0;
    const request = async <T>(): Promise<T> => {
      calls += 1;
      return { items: [feature(1)], total: 1 } as T;
    };
    expect(await loadAllProductFeatures("p1", request)).toHaveLength(1);
    expect(calls).toBe(1);
  });
});

describe("buildEntitlements", () => {
  it("builds a complete snapshot for every set feature and omits blanks", () => {
    const features = [feature(1), feature(2), feature(3, "limit")];
    const { entitlements, error } = buildEntitlements(features, {
      f1: "true",
      f2: "",
      f3: "unlimited",
    });
    expect(error).toBeNull();
    expect(entitlements).toEqual({
      feature_1: { value_type: "boolean", value: true },
      feature_3: { value_type: "limit", value: null, unlimited: true },
    });
  });

  it("rejects a non-integer numeric value", () => {
    const { error } = buildEntitlements([feature(1, "quota")], { f1: "1.5" });
    expect(error).toContain("whole number");
  });
});

describe("draftFromSnapshot", () => {
  it("prefills editor values from the current snapshot", () => {
    const features = [feature(1), feature(2), feature(3, "limit")];
    const draft = draftFromSnapshot(features, [
      { feature_key_snapshot: "feature_1", entitlement_value: { value_type: "boolean", value: true } },
      { feature_key_snapshot: "feature_3", entitlement_value: { value_type: "limit", value: 25 } },
    ]);
    expect(draft).toEqual({ f1: "true", f3: "25" });
  });
});
