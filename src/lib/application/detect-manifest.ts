// Classifier that distinguishes a "multi-row manifest" application file
// (a CSV with N rows or a JSON array with N objects) from a normal
// "single-product" application file. Used by the batch route to figure
// out whether a dropped application file is actually a roster of N
// products that should pair to N images, or a single application that
// should pair to one (or be broadcast across many).
//
// Pure structural detection. No vision, no I/O. The route + the
// structured parsers both consume this so the rule lives in one place.

import { parse as parseCsv } from "csv-parse/sync";

// Column-header normaliser — accepts the most common reviewer-export
// conventions for "which image does this row describe".
const FILENAME_COLUMN_ALIASES = new Set([
  "filename",
  "file",
  "image",
  "image_filename",
  "image_name",
  "label",
  "label_filename",
  "label_image",
  "cola_number",
  "cola",
  "cola_id",
  "id",
]);

function normaliseColumnName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[\s_-]+/g, "_");
}

/**
 * Find the filename alias across every row, not just the first one.
 * JSON rows can carry different keys, so the answer must not depend on
 * row order or key order: collect every normalised key, then take the
 * alias that appears earliest in FILENAME_COLUMN_ALIASES. The result is
 * the normalised alias, not a raw key, because rows may spell it
 * differently (`Filename`, `filename`, `File Name`...). Read a row's
 * values for it with `filenameValues`.
 */
export function findFilenameAlias(rows: readonly Record<string, string>[]): string | null {
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) seen.add(normaliseColumnName(key));
  }
  for (const alias of FILENAME_COLUMN_ALIASES) {
    if (seen.has(alias)) return alias;
  }
  return null;
}

/** Every value in `row` whose key normalises to `alias`, in key order. */
export function filenameValues(row: Record<string, string>, alias: string): string[] {
  return Object.keys(row)
    .filter((key) => normaliseColumnName(key) === alias)
    .map((key) => row[key]!)
    .filter((value) => value !== "");
}

export type ManifestShape =
  | {
      kind: "single-row";
      /** Always exactly one row. */
      rows: [Record<string, string>];
      hasFilenameColumn: false;
    }
  | {
      kind: "multi-row";
      rows: Record<string, string>[];
      /** True iff any column header normalises to a known
       *  filename-pointing alias. When false, the route falls back to
       *  positional pairing or surfaces the rows as orphans. */
      hasFilenameColumn: boolean;
      /** The actual column name that matched the alias, if any. The
       *  pairer reads `row[filenameColumn]` to look up the image. */
      filenameColumn: string | null;
      /** True for a filename-keyed object map. Its synthesized
       *  `filename` field is the only filename; inner rows may carry
       *  unrelated filename-like keys that must not override it. */
      keyedMap?: true;
    }
  | {
      kind: "unparseable";
      reason: string;
    };

/**
 * Detect whether a CSV string describes a multi-row manifest or a
 * single-product application. The CSV is parsed once with `columns:
 * true` (header row → object keys). Empty CSVs are `unparseable`.
 */
export function detectCsvManifestShape(text: string): ManifestShape {
  let rows: Record<string, string>[];
  try {
    rows = parseCsv(text, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
  } catch (err) {
    return { kind: "unparseable", reason: `CSV parse error: ${(err as Error).message}` };
  }
  if (rows.length === 0) {
    return { kind: "unparseable", reason: "CSV is empty." };
  }
  if (rows.length === 1) {
    return {
      kind: "single-row",
      rows: [rows[0]!],
      hasFilenameColumn: false,
    };
  }
  // Multi-row. Find a filename-pointing column.
  const columns = Object.keys(rows[0]!);
  let filenameColumn: string | null = null;
  for (const col of columns) {
    if (FILENAME_COLUMN_ALIASES.has(normaliseColumnName(col))) {
      filenameColumn = col;
      break;
    }
  }
  return {
    kind: "multi-row",
    rows,
    hasFilenameColumn: filenameColumn !== null,
    filenameColumn,
  };
}

/**
 * Detect whether a JSON string describes a multi-row manifest (array of
 * length > 1) or a single-product application (object, or single-element
 * array). Empty arrays / non-object roots are `unparseable`.
 */
export function detectJsonManifestShape(text: string): ManifestShape {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { kind: "unparseable", reason: `JSON parse error: ${(err as Error).message}` };
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { kind: "unparseable", reason: "JSON array is empty." };
    }
    // Coerce each element into a Record<string, string> the pairer
    // can consume. Nested objects are flattened one level the same
    // way parseApplicationJson handles them.
    const rows: Record<string, string>[] = parsed.map((el) => coerceToRow(el));
    if (rows.length === 1) {
      return { kind: "single-row", rows: [rows[0]!], hasFilenameColumn: false };
    }
    // Find filename column.
    const columns = Object.keys(rows[0]!);
    let filenameColumn: string | null = null;
    for (const col of columns) {
      if (FILENAME_COLUMN_ALIASES.has(normaliseColumnName(col))) {
        filenameColumn = col;
        break;
      }
    }
    return {
      kind: "multi-row",
      rows,
      hasFilenameColumn: filenameColumn !== null,
      filenameColumn,
    };
  }
  if (typeof parsed === "object" && parsed !== null) {
    // Filename-keyed object map.
    //
    // The natural shape a reviewer writes when assembling a batch
    // manifest by hand: `{ "<image-filename>": { <row> }, ... }`.
    // Detect it by checking whether every top-level key looks like
    // an image filename (matching the same MIME allow-list the route
    // accepts), and treat each entry as one manifest row with an
    // implicit `filename` field. Without this branch, the
    // single-row fallback would flatten every nested key into the
    // top-level object and the downstream parser would see garbage
    // field names like `deg-beer-0005.png_brand_name`.
    const keys = Object.keys(parsed as Record<string, unknown>);
    const imageKeyRe = /\.(jpe?g|png|webp|heic|heif|tiff?|bmp)$/i;
    const allImageKeys =
      keys.length > 0 && keys.every((k) => imageKeyRe.test(k));
    if (allImageKeys) {
      const rows: Record<string, string>[] = keys.map((k) => {
        const inner = coerceToRow((parsed as Record<string, unknown>)[k]);
        // Override or set the `filename` key so the route's
        // inline-manifest pairer can resolve each row to its image.
        inner.filename = k;
        return inner;
      });
      if (rows.length === 1) {
        return {
          kind: "single-row",
          rows: [rows[0]!],
          hasFilenameColumn: false,
        };
      }
      return {
        kind: "multi-row",
        rows,
        hasFilenameColumn: true,
        filenameColumn: "filename",
        keyedMap: true,
      };
    }
    return {
      kind: "single-row",
      rows: [coerceToRow(parsed)],
      hasFilenameColumn: false,
    };
  }
  return { kind: "unparseable", reason: "JSON root must be an object or an array." };
}

/** Flatten one level of nested object → string-valued top-level row.
 *  Matches the convention `parseApplicationJson` already uses so the
 *  downstream `rowToDeclared` accepts both shapes uniformly.
 *
 *  Special case: a top-level `fields` wrapper (the convention the
 *  project's own ground-truth files use, and a natural shape for a
 *  reviewer-authored manifest) is hoisted directly to the row's top
 *  level rather than being prefixed with `fields_*`. This means
 *  `{ id: "x", fields: { brand_name: "X" } }` becomes
 *  `{ id: "x", brand_name: "X" }` — exactly what `rowToDeclared`
 *  expects to consume. */
function coerceToRow(record: unknown): Record<string, string> {
  if (typeof record !== "object" || record === null) return {};
  const row: Record<string, string> = {};
  for (const [k, v] of Object.entries(record as Record<string, unknown>)) {
    if (v == null) continue;
    if (typeof v === "object" && !Array.isArray(v)) {
      // `fields` wrapper hoists to top level. Recursively flatten so
      // any nested net_contents / producer object inside also reaches
      // the row uniformly.
      if (k === "fields") {
        const inner = coerceToRow(v);
        for (const [ik, iv] of Object.entries(inner)) {
          row[ik] = iv;
        }
        continue;
      }
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
        if (sv == null) continue;
        row[`${k}_${sk}`] = String(sv);
      }
      if (k === "net_contents" && "value" in (v as object) && "unit" in (v as object)) {
        const obj = v as { value: unknown; unit: unknown };
        row.net_contents = `${obj.value} ${obj.unit}`;
      }
    } else {
      row[k] = String(v);
    }
  }
  return row;
}
