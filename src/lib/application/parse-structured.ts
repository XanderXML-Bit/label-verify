import type { DeclaredFields } from "@/lib/types";
import { rowToDeclared } from "./row-to-declared";
import {
  detectJsonManifestShape,
  detectCsvManifestShape,
  filenameValues,
  findFilenameAlias,
} from "./detect-manifest";

// ─── Structured-format parsers (JSON, CSV) ─────────────────────────────────
//
// JSON: accepts a single record, an array, OR a filename-keyed object
// map (the natural shape a reviewer writes when assembling a manifest
// by hand). When the caller knows which image is being verified
// (single-image-plus-multi-row-manifest flow), it can pass
// `imageFilename` so the right row is picked.
//
// CSV: same — single row, or multi-row with a `filename` / `image` /
// `label` column. `imageFilename` resolves to the matching row.
//
// When the file contains multiple rows AND no `imageFilename` is
// supplied, the first row is used and a warning is surfaced (the
// reviewer probably meant to use the batch flow).

interface ParseOptions {
  /**
   * Filename of the image being verified, if known. Used to pick the
   * matching row out of a multi-row manifest. Match is case-insensitive
   * and tolerates path-prefix differences.
   */
  imageFilename?: string;
}

function basename(filename: string): string {
  const slash = filename.lastIndexOf("/");
  const back = filename.lastIndexOf("\\");
  const cut = Math.max(slash, back);
  return cut >= 0 ? filename.slice(cut + 1) : filename;
}

function stemOf(filename: string): string {
  const base = basename(filename);
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

/**
 * Prefer a unique basename match. Compare stems only when no basename
 * matches. `namesOf` returns every filename a row declares; a row
 * matches when any of them does, so the result does not depend on row
 * order or on which spelling of the filename key a row uses.
 */
function pickRowByFilename(
  rows: Record<string, string>[],
  imageFilename: string,
  namesOf: (row: Record<string, string>) => string[],
): Record<string, string> | undefined {
  const target = basename(imageFilename);
  const targetBase = target.toLowerCase();
  const targetStem = stemOf(target);
  const exact = rows.filter((row) =>
    namesOf(row).some((name) => basename(name).toLowerCase() === targetBase),
  );
  const matches = exact.length ? exact : rows.filter((row) =>
    namesOf(row).some((name) => stemOf(name) === targetStem),
  );

  if (matches.length > 1) {
    throw new Error(
      `Multiple manifest rows match image "${target}". Upload a manifest with only the intended row for this image.`,
    );
  }
  return matches[0];
}

export function parseApplicationJson(
  text: string,
  options: ParseOptions = {},
): {
  fields: Partial<DeclaredFields>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const shape = detectJsonManifestShape(text);
  if (shape.kind === "unparseable") {
    throw new Error(shape.reason);
  }

  if (shape.kind === "multi-row") {
    // Try to pick the row matching the caller-supplied image filename.
    // Filename-keyed object maps use only their top-level image key
    // (the synthesized `filename` field); an inner `Filename` must not
    // override it. JSON arrays can have different keys per row, so
    // find the filename alias across all rows and read every spelling
    // of it on every row.
    const alias = shape.keyedMap ? null : findFilenameAlias(shape.rows);
    const namesOf = shape.keyedMap
      ? (row: Record<string, string>) => (row.filename ? [row.filename] : [])
      : alias
        ? (row: Record<string, string>) => filenameValues(row, alias)
        : null;
    if (options.imageFilename && namesOf) {
      const row = pickRowByFilename(
        shape.rows,
        options.imageFilename,
        namesOf,
      );
      if (row) {
        return { fields: rowToDeclared(row), warnings };
      }
      warnings.push(
        `Manifest has ${shape.rows.length} rows but none matched image "${basename(options.imageFilename)}"; using the first row instead. Verify the manifest's filename column matches the uploaded image's filename.`,
      );
    } else {
      warnings.push(
        `JSON contains ${shape.rows.length} rows; using the first. Use the batch endpoint for multi-row inputs, or upload the image alongside this manifest so the matching row is picked automatically.`,
      );
    }
    return { fields: rowToDeclared(shape.rows[0]!), warnings };
  }

  // single-row: detectJsonManifestShape already produced a usable row.
  return { fields: rowToDeclared(shape.rows[0]!), warnings };
}

export function parseApplicationCsv(
  text: string,
  options: ParseOptions = {},
): {
  fields: Partial<DeclaredFields>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const shape = detectCsvManifestShape(text);
  if (shape.kind === "unparseable") {
    throw new Error(shape.reason);
  }

  if (shape.kind === "multi-row") {
    if (options.imageFilename && shape.hasFilenameColumn && shape.filenameColumn) {
      const column = shape.filenameColumn;
      const row = pickRowByFilename(
        shape.rows,
        options.imageFilename,
        (r) => (r[column] ? [r[column]] : []),
      );
      if (row) {
        return { fields: rowToDeclared(row), warnings };
      }
      warnings.push(
        `CSV manifest has ${shape.rows.length} rows but none matched image "${basename(options.imageFilename)}"; using the first row instead.`,
      );
    } else {
      warnings.push(
        `CSV contains ${shape.rows.length} rows; using the first. Use the batch endpoint for multi-row inputs, or upload the image alongside this manifest so the matching row is picked automatically.`,
      );
    }
    return { fields: rowToDeclared(shape.rows[0]!), warnings };
  }

  return { fields: rowToDeclared(shape.rows[0]!), warnings };
}

// Re-export ParseOptions so callers (parseApplication) can build it
// from form input without re-declaring the shape.
export type { ParseOptions as StructuredParseOptions };

// Fallback shim for legacy callers that import only the parsers. Will
// be removed once every consumer is on the options-aware overload.
