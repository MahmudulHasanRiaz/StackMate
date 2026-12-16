/**
 * Feature bulk JSON import — parse/validate/chunk helpers.
 *
 * Accepts either the bulk-endpoint envelope `{ "features": [...] }`
 * or a bare array `[...]`. Each row mirrors CreateProductFeatureSchema
 * (packages/contracts/src/domains/catalog.ts): feature_key, name,
 * description (preserved verbatim, only outer whitespace trimmed to
 * match the server schema), value_type, unit, default_value.
 * Unknown extra fields (e.g. catalogue metadata like `_group`) are
 * ignored so a catalogue export can be imported as-is.
 *
 * The bulk endpoint caps 100 rows/request, so imports are split into
 * sequential 100-row chunks automatically.
 */

export const FEATURE_IMPORT_CHUNK_SIZE = 100;

const VALUE_TYPES = ["boolean", "limit", "quota", "metered"] as const;
export type FeatureImportValueType = (typeof VALUE_TYPES)[number];

const FEATURE_KEY_RE = /^[a-z][a-z0-9_.]*$/;

export interface FeatureImportRow {
  feature_key: string;
  name: string;
  description?: string;
  value_type: FeatureImportValueType;
  unit?: string;
  default_value?: unknown;
}

export interface FeatureImportError {
  /** 0-based row index in the source array, or -1 for file-level errors. */
  index: number;
  feature_key: string | null;
  message: string;
}

export interface FeatureImportPreview {
  /** Rows that passed client validation, in source order. */
  valid: FeatureImportRow[];
  /** Source indexes of the valid rows (parallel to `valid`). */
  validIndexes: number[];
  errors: FeatureImportError[];
  /** Total rows found in the source (valid + invalid). */
  total: number;
  /** Number of 100-row requests the valid rows will be sent as. */
  chunkCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRow(
  raw: unknown,
  index: number,
  seenKeys: Map<string, number>,
): { row?: FeatureImportRow; errors: FeatureImportError[] } {
  const errors: FeatureImportError[] = [];
  const fail = (feature_key: string | null, message: string) =>
    errors.push({ index, feature_key, message });

  if (!isRecord(raw)) {
    fail(null, "Row must be a JSON object.");
    return { errors };
  }

  const rawKey = typeof raw.feature_key === "string" ? raw.feature_key : null;
  const key = rawKey?.trim().toLowerCase() ?? "";
  if (key.length < 2 || key.length > 120 || !FEATURE_KEY_RE.test(key)) {
    fail(
      rawKey,
      "feature_key must be snake_case starting with a letter (2–120 chars), e.g. b1_extra.",
    );
  } else if (seenKeys.has(key)) {
    fail(key, `Duplicate feature_key in this file (first at row ${(seenKeys.get(key) ?? 0) + 1}).`);
  } else {
    seenKeys.set(key, index);
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name.length < 2 || name.length > 160) {
    fail(rawKey, "name is required (2–160 chars).");
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== "string") {
      fail(rawKey, "description must be a string.");
    } else if (raw.description.trim().length > 2000) {
      fail(rawKey, "description must be 2000 chars or fewer.");
    } else if (raw.description.trim().length > 0) {
      // Preserved as written; only outer whitespace is trimmed,
      // matching the server schema.
      description = raw.description.trim();
    }
  }

  const valueType = raw.value_type;
  if (
    typeof valueType !== "string" ||
    !(VALUE_TYPES as readonly string[]).includes(valueType)
  ) {
    fail(rawKey, `value_type must be one of: ${VALUE_TYPES.join(", ")}.`);
  }

  let unit: string | undefined;
  if (raw.unit !== undefined && raw.unit !== null) {
    if (typeof raw.unit !== "string" || raw.unit.trim().length > 50) {
      fail(rawKey, "unit must be a string of 50 chars or fewer.");
    } else if (raw.unit.trim().length > 0) {
      unit = raw.unit.trim();
    }
  }

  if (errors.length > 0) return { errors };

  const row: FeatureImportRow = {
    feature_key: key,
    name,
    value_type: valueType as FeatureImportValueType,
  };
  if (description !== undefined) row.description = description;
  if (unit !== undefined) row.unit = unit;
  if (raw.default_value !== undefined) row.default_value = raw.default_value;
  return { row, errors };
}

/**
 * Parse pasted/file JSON text into a preview. Never throws — syntax
 * and shape problems come back as file-level errors (index -1).
 */
export function parseFeatureImport(text: string): FeatureImportPreview {
  const empty: FeatureImportPreview = {
    valid: [],
    validIndexes: [],
    errors: [],
    total: 0,
    chunkCount: 0,
  };
  if (!text.trim()) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ...empty,
      errors: [
        {
          index: -1,
          feature_key: null,
          message: `Invalid JSON: ${err instanceof Error ? err.message : "could not parse"}`,
        },
      ],
    };
  }

  const rows: unknown = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed)
      ? parsed.features
      : undefined;
  if (!Array.isArray(rows)) {
    return {
      ...empty,
      errors: [
        {
          index: -1,
          feature_key: null,
          message:
            'Expected a JSON array of features, or an object like { "features": [...] }.',
        },
      ],
    };
  }
  if (rows.length === 0) {
    return {
      ...empty,
      errors: [
        { index: -1, feature_key: null, message: "No features found in the JSON." },
      ],
    };
  }

  const seenKeys = new Map<string, number>();
  const valid: FeatureImportRow[] = [];
  const validIndexes: number[] = [];
  const errors: FeatureImportError[] = [];
  rows.forEach((raw, index) => {
    const result = validateRow(raw, index, seenKeys);
    if (result.row) {
      valid.push(result.row);
      validIndexes.push(index);
    }
    errors.push(...result.errors);
  });

  return {
    valid,
    validIndexes,
    errors,
    total: rows.length,
    chunkCount: Math.ceil(valid.length / FEATURE_IMPORT_CHUNK_SIZE),
  };
}

/** Split valid rows into endpoint-sized chunks (100 max each). */
export function chunkFeatureImport(
  rows: FeatureImportRow[],
  size: number = FEATURE_IMPORT_CHUNK_SIZE,
): FeatureImportRow[][] {
  const chunks: FeatureImportRow[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}
