import { apiRequest } from "./api-client";
import type { FeatureDto } from "../sections/features";

/**
 * License entitlement helpers.
 *
 * The product-features endpoint caps `limit` at 100 (parseListQuery),
 * so a product with more than 100 features (EcoMate Single Tenant has
 * 118) was silently truncated in the manual-grant dialog. Always page
 * through every page here — never a single `?limit=100` request.
 */
export const FEATURE_PAGE_SIZE = 100;

export interface FeaturePage {
  items: FeatureDto[];
  total?: number;
}

export async function loadAllProductFeatures(
  productId: string,
  request: <T>(path: string) => Promise<T> = apiRequest,
): Promise<FeatureDto[]> {
  const all: FeatureDto[] = [];
  for (let page = 1; ; page += 1) {
    const res = await request<FeaturePage>(
      `/api/v1/admin/products/${productId}/features?limit=${FEATURE_PAGE_SIZE}&page=${page}`,
    );
    all.push(...res.items);
    if (res.items.length < FEATURE_PAGE_SIZE) break;
    if (typeof res.total === "number" && all.length >= res.total) break;
  }
  return all;
}

/** Editor draft: feature id -> "" (omit/default) | "true" | "false" | number | "unlimited". */
export type EntitlementDraftValues = Record<string, string>;

export interface SnapshotItemLike {
  feature_key_snapshot: string;
  entitlement_value?: unknown;
}

/** Prefill the editor from a stored snapshot item value. */
export function draftValueFromSnapshotValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    if (o.unlimited === true) return "unlimited";
    if (typeof o.value === "boolean") return o.value ? "true" : "false";
    if (typeof o.value === "number") return String(o.value);
    return "";
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  return "";
}

export function draftFromSnapshot(
  features: FeatureDto[],
  items: SnapshotItemLike[],
): EntitlementDraftValues {
  const byKey = new Map(items.map((i) => [i.feature_key_snapshot, i.entitlement_value]));
  const draft: EntitlementDraftValues = {};
  for (const f of features) {
    if (byKey.has(f.feature_key)) {
      draft[f.id] = draftValueFromSnapshotValue(byKey.get(f.feature_key));
    }
  }
  return draft;
}

export interface BuildEntitlementsResult {
  entitlements: Record<string, unknown>;
  error: string | null;
}

/**
 * Build the COMPLETE entitlement snapshot payload from the editor
 * draft. Blank features are omitted (product default / removed from
 * the snapshot); every non-blank feature is included, so amending
 * sends the full set, never a delta that would drop the rest.
 */
export function buildEntitlements(
  features: FeatureDto[],
  values: EntitlementDraftValues,
): BuildEntitlementsResult {
  const entitlements: Record<string, unknown> = {};
  for (const f of features) {
    const v = (values[f.id] ?? "").trim();
    if (!v) continue;
    if (f.value_type === "boolean") {
      if (v !== "true" && v !== "false") {
        return { entitlements: {}, error: `${f.name} must be true or false.` };
      }
      entitlements[f.feature_key] = { value_type: "boolean", value: v === "true" };
    } else if (v === "unlimited") {
      entitlements[f.feature_key] = {
        value_type: f.value_type,
        value: null,
        unlimited: true,
        ...(f.unit ? { unit: f.unit } : {}),
      };
    } else {
      if (!/^\d+$/.test(v)) {
        return {
          entitlements: {},
          error: `${f.name} must be a whole number of 0 or more, or Unlimited.`,
        };
      }
      entitlements[f.feature_key] = {
        value_type: f.value_type,
        value: Number(v),
        ...(f.unit ? { unit: f.unit } : {}),
      };
    }
  }
  return { entitlements, error: null };
}
