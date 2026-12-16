/**
 * Feature bulk JSON import parser — envelope/bare array, description
 * preservation, per-row errors, duplicate keys, 100-row chunking
 * (118-row catalogue → chunks of 100 + 18).
 */
import { describe, it, expect } from "vitest";
import {
  chunkFeatureImport,
  parseFeatureImport,
  FEATURE_IMPORT_CHUNK_SIZE,
} from "./feature-json-import";

function row(i: number) {
  return {
    feature_key: `feature_${i}`,
    name: `Feature ${i}`,
    description: `Group X — feature ${i}; main feature.`,
    value_type: "boolean",
    default_value: { value_type: "boolean", value: false },
  };
}

describe("parseFeatureImport", () => {
  it("accepts the { features: [...] } envelope and preserves description", () => {
    const preview = parseFeatureImport(JSON.stringify({ features: [row(1)] }));
    expect(preview.errors).toEqual([]);
    expect(preview.total).toBe(1);
    expect(preview.valid[0]).toEqual(row(1));
    expect(preview.chunkCount).toBe(1);
  });

  it("accepts a bare array and ignores unknown metadata fields", () => {
    const withMeta = { ...row(2), _group: "A", _dependencies: ["storefront"] };
    const preview = parseFeatureImport(JSON.stringify([withMeta]));
    expect(preview.errors).toEqual([]);
    expect(preview.valid[0]).toEqual(row(2));
  });

  it("118 rows preview as 2 chunks (100 + 18)", () => {
    const rows = Array.from({ length: 118 }, (_, i) => row(i + 1));
    const preview = parseFeatureImport(JSON.stringify({ features: rows }));
    expect(preview.valid).toHaveLength(118);
    expect(preview.chunkCount).toBe(2);
    const chunks = chunkFeatureImport(preview.valid);
    expect(chunks.map((c) => c.length)).toEqual([100, 18]);
    expect(FEATURE_IMPORT_CHUNK_SIZE).toBe(100);
  });

  it("reports invalid JSON and wrong shape as file-level errors", () => {
    expect(parseFeatureImport("{nope").errors[0]?.index).toBe(-1);
    expect(parseFeatureImport('{"nope":1}').errors[0]?.index).toBe(-1);
    expect(parseFeatureImport('{"features":[]}').errors[0]?.message).toContain(
      "No features",
    );
    expect(parseFeatureImport("   ")).toEqual({
      valid: [],
      validIndexes: [],
      errors: [],
      total: 0,
      chunkCount: 0,
    });
  });

  it("keeps valid rows and reports per-row errors with source indexes", () => {
    const preview = parseFeatureImport(
      JSON.stringify([
        row(1),
        { feature_key: "Bad-Key", name: "x", value_type: "nope" },
        row(1),
        "not-an-object",
        { ...row(3), description: 42 },
      ]),
    );
    expect(preview.total).toBe(5);
    expect(preview.valid.map((r) => r.feature_key)).toEqual(["feature_1"]);
    expect(preview.validIndexes).toEqual([0]);
    const byIndex = new Map<number, string[]>();
    for (const e of preview.errors) {
      byIndex.set(e.index, [...(byIndex.get(e.index) ?? []), e.message]);
    }
    expect(byIndex.get(1)?.join(" ")).toContain("feature_key");
    expect(byIndex.get(1)?.join(" ")).toContain("value_type");
    expect(byIndex.get(2)?.join(" ")).toContain("Duplicate");
    expect(byIndex.get(3)?.join(" ")).toContain("object");
    expect(byIndex.get(4)?.join(" ")).toContain("description");
  });

  it("lowercases keys and trims name/description edges only", () => {
    const preview = parseFeatureImport(
      JSON.stringify([
        {
          feature_key: "  StoreFront ",
          name: "  Storefront  ",
          description: "  Group A — Storefront.  ",
          value_type: "boolean",
        },
      ]),
    );
    expect(preview.valid[0]).toEqual({
      feature_key: "storefront",
      name: "Storefront",
      description: "Group A — Storefront.",
      value_type: "boolean",
    });
  });
});

describe("chunkFeatureImport", () => {
  it("chunks exactly at the endpoint cap", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      feature_key: `f_${i}`,
      name: `F ${i}`,
      value_type: "boolean" as const,
    }));
    expect(chunkFeatureImport(rows).map((c) => c.length)).toEqual([100, 100]);
    expect(chunkFeatureImport([])).toEqual([]);
  });
});
