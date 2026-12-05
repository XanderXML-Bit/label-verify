import { NextResponse } from "next/server";
import { parse as parseCsv } from "csv-parse/sync";
import { DeclaredFieldsSchema } from "@/lib/types";
import {
  BatchStoreFullError,
  createBatch,
  deleteBatch,
  type BatchItem,
} from "@/lib/batch-store";
import {
  configuredMaxBatchItems,
  MAX_BATCH_BODY_BYTES,
} from "@/lib/batch-capacity";
import { callerKey, rateLimit } from "@/lib/rate-limit";
import { rowToDeclared } from "@/lib/application/row-to-declared";
import { parseApplication } from "@/lib/application/parse";
import type { DeclaredFields, VerifyResponse } from "@/lib/types";
import {
  detectCsvManifestShape,
  detectJsonManifestShape,
} from "@/lib/application/detect-manifest";
import {
  classifyFile,
  competingApplications,
  stem as pairingStem,
} from "@/lib/batch-pairing";
import {
  pairByContent,
  pairByFilenameStem,
  summarize,
  type ApplicationFingerprint,
  type ImageFingerprint,
  type PairingSummary,
  type SkippedImage,
} from "@/lib/batch-pairing";
import { preprocessImage } from "@/lib/preprocess";
import { GeminiFlashExtractor } from "@/lib/vision/gemini";
import { liveModelsEnabled, offlineDemoBody, providerKey } from "@/lib/demo-mode";
import { withRequestId } from "@/lib/request-id";

export {
  uploadMethodNotAllowed as DELETE,
  uploadMethodNotAllowed as GET,
  uploadMethodNotAllowed as HEAD,
  uploadMethodNotAllowed as PATCH,
  uploadMethodNotAllowed as PUT,
  uploadOptions as OPTIONS,
} from "@/lib/request-id";

export const runtime = "nodejs";
export const maxDuration = 60;

// Interactive batch cap. Computed from provider RPM × stream window
// (see lib/batch-capacity.ts) — yields ~100 labels by default for
// Gemini Flash-Lite Tier 1, scales up if GEMINI_RPM_LIMIT is bumped.
// Hard ceiling MAX_BATCH_SIZE (env, default 1000) overrides upward.
export const MAX_BATCH_ITEMS = configuredMaxBatchItems();
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Lower per-IP create-rate so a single client can't queue dozens of
// 100-item batches in a minute and starve the stream worker.
const RATE_LIMIT_BATCH_PER_MIN = Number(process.env.RATE_LIMIT_BATCH_PER_MIN ?? 3);

const ACCEPTED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
]);

/**
 * POST /api/verify/batch
 *
 * Accepts a multipart/form-data body:
 *   - "manifest"  CSV or JSON of declared fields per row, with at minimum
 *                 a "filename" column to pair with images.
 *   - "image"     repeated; each file's `name` must match a manifest row.
 *
 * Returns { batchId }. The client then opens an SSE connection to
 *   GET /api/verify/batch/<id>/stream
 * which kicks off per-item verifications and streams results back.
 *
 * Capacity:
 *   - Item count capped at MAX_BATCH_ITEMS (computed from
 *     GEMINI_RPM_LIMIT × stream window, ceilinged by MAX_BATCH_SIZE).
 *   - Body bytes capped at MAX_BATCH_BYTES (256 MiB by default; small
 *     enough to stay materially under the 1 GB function memory after
 *     formData buffering, big enough for ~100 real label photos).
 *   - Per-IP rate limit dedicated to batch creation (`batch-create:`
 *     bucket), at RATE_LIMIT_BATCH_PER_MIN (default 3/min) — distinct
 *     from /api/verify so a noisy batch client cannot starve single-
 *     image traffic.
 */
export const MAX_BATCH_BYTES = MAX_BATCH_BODY_BYTES;

// Per-request cache for already-parsed application files. Previously
// stashed via File mutation (`(file as any).__cachedParsed = ...`),
// which leaked `@ts-expect-error` suppressions throughout this route
// AND was a runtime hazard (File is structured-cloneable; mutations
// don't survive any clone). WeakMap is the proper shape: typed,
// garbage-collected with the File reference, and unambiguous about
// the cache being request-local. Per Agent D code-quality audit
// 2026-05-13.
type ParsedApplication = Awaited<ReturnType<typeof parseApplication>>;

export const POST = withRequestId(async (req) => {
  // Keyless public demo: batch verification always needs live model calls.
  if (!liveModelsEnabled()) {
    return NextResponse.json(offlineDemoBody(), { status: 503 });
  }
  const parsedAppCache = new WeakMap<File, ParsedApplication>();
  // Cache each File's bytes to read it at most once per request.
  // Previously, multiple code paths (inline-manifest detection, content-pairing
  // fingerprint, broadcast, per-pair verify) each independently called
  // `file.arrayBuffer()` on the same File, which is implementation-
  // defined on undici's web-streams-backed File at the edge runtime
  // (the body stream can be one-shot, surfacing as "The stream has
  // already been read."). Buffering once removes the foot-gun.
  const fileBytesCache = new WeakMap<File, Buffer>();
  const readFileBytes = async (f: File): Promise<Buffer> => {
    const cached = fileBytesCache.get(f);
    if (cached) return cached;
    const buf = Buffer.from(await f.arrayBuffer());
    fileBytesCache.set(f, buf);
    return buf;
  };
  const key = callerKey(req.headers);
  const rl = rateLimit(`batch-create:${key}`, {
    perMinute: RATE_LIMIT_BATCH_PER_MIN,
    burst: RATE_LIMIT_BATCH_PER_MIN,
  });
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `Batch creation rate limit exceeded. Try again in ${rl.resetSeconds}s.` },
      {
        status: 429,
        headers: {
          "Retry-After": String(rl.resetSeconds),
          "X-RateLimit-Remaining": "0",
        },
      },
    );
  }

  const lenHeader = req.headers.get("content-length");
  if (!lenHeader) {
    return NextResponse.json(
      { error: "Batch uploads require a Content-Length header." },
      { status: 411 },
    );
  }
  const declaredLength = Number(lenHeader);
  if (!Number.isFinite(declaredLength) || declaredLength < 0) {
    return NextResponse.json(
      { error: "Invalid Content-Length header." },
      { status: 400 },
    );
  }
  if (declaredLength > MAX_BATCH_BYTES) {
    return NextResponse.json(
      {
        error: `Batch body exceeds ${MAX_BATCH_BYTES} bytes. Split the upload into multiple smaller batches.`,
      },
      { status: 413 },
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(
      { error: "Body must be multipart/form-data." },
      { status: 400 },
    );
  }

  // Two supported paths for a batch:
  //
  //   1. EXPLICIT MANIFEST. A `manifest` form field (CSV or JSON) names
  //      each image by `filename` and inlines its declared fields. Use
  //      when an upstream system exports a structured manifest.
  //
  //   2. AUTO-PAIR (no manifest). The upload contains image files
  //      (JPEG/PNG/WebP/HEIC/HEIF) AND application files (PDF / JSON /
  //      CSV / MD / TXT). The route pairs them by filename stem
  //      (case-insensitive, ext-insensitive), parses each application
  //      file via `parseApplication`, and builds the batch. Use when
  //      the reviewer has a folder of paired files keyed by COLA
  //      number or brand slug.
  //
  // The response always includes a `pairing` summary so the operator
  // can see exactly what was matched and what was left over before
  // any vision call fires.
  const manifestEntry = form.get("manifest");
  const hasManifest = typeof manifestEntry === "string" && manifestEntry.trim().length > 0;

  const items: Omit<BatchItem, "status">[] = [];
  // Position of each uploaded file among the form's file parts. The client
  // appends files in the same order, so rows can find their own preview even
  // when two uploads share a filename.
  const uploadIndex = new Map<File, number>();
  for (const [, value] of form.entries()) {
    if (value instanceof File) uploadIndex.set(value, uploadIndex.size);
  }
  // Every accepted row carries its original upload position. A missing
  // lookup means the intake map and the pairing disagree, which is a
  // server bug, not a reason to guess a position.
  function uploadOf(file: File): number {
    const upload = uploadIndex.get(file);
    if (upload === undefined) {
      throw new Error(`Batch intake invariant failed: ${file.name} has no upload position.`);
    }
    return upload;
  }
  const pairingErrors: string[] = [];
  const skippedImages: SkippedImage[] = [];
  function rejectMatchedImage(file: File, detail: string) {
    skippedImages.push({ image: file.name, upload: uploadOf(file), reason: "matched-invalid", detail });
    pairingErrors.push(`${file.name}: ${detail}`);
  }
  // Non-fatal pairing notes — surfaces things like "scanned PDF was
  // parsed via vision OCR fallback at low confidence; verify the
  // declared values for this row." Distinguished from pairingErrors
  // (which gate the pair out) so the reviewer sees the verify proceed
  // with the caveat attached.
  const pairingWarnings: string[] = [];
  let pairing: PairingSummary;

  if (hasManifest) {
    // ─── Path 1: explicit manifest ────────────────────────────────────────
    let manifestRows: Record<string, string>[];
    try {
      const j = JSON.parse(manifestEntry as string);
      manifestRows = Array.isArray(j) ? j : [j];
    } catch {
      try {
        manifestRows = parseCsv(manifestEntry as string, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
        });
      } catch (e) {
        return NextResponse.json(
          {
            error: `Manifest could not be parsed as JSON or CSV: ${(e as Error).message}`,
          },
          { status: 400 },
        );
      }
    }

    if (manifestRows.length === 0) {
      return NextResponse.json(
        { error: "Manifest is empty." },
        { status: 400 },
      );
    }
    if (manifestRows.length > MAX_BATCH_ITEMS) {
      return NextResponse.json(
        { error: `Batch exceeds maximum capacity (${MAX_BATCH_ITEMS} items).` },
        { status: 413 },
      );
    }

    // Application documents can stay staged beside the images. Index only
    // images so a document cannot collide with an image stem.
    const imageFiles: File[] = [];
    for (const [key, value] of form.entries()) {
      if (key !== "manifest" && value instanceof File && classifyFile(value) === "image") {
        imageFiles.push(value);
      }
    }
    if (imageFiles.length === 0) {
      return NextResponse.json(
        { error: "No images provided." },
        { status: 400 },
      );
    }
    const indexedImages = indexManifestImages(imageFiles);
    if (indexedImages instanceof Response) return indexedImages;
    const filenames = manifestRows.map((row) =>
      (row.filename ?? row.file ?? row.image ?? "").trim(),
    );
    const duplicateKey = repeatedManifestStem(filenames, new Set());
    if (duplicateKey !== undefined) return rejectManifestStem(duplicateKey);

    const pairs: Array<{ image: string; application: string; stem: string }> = [];
    const matchedImages = new Set<File>();
    for (let i = 0; i < manifestRows.length; i++) {
      const row = manifestRows[i]!;
      const filename = filenames[i]!;
      if (!filename) {
        pairingErrors.push(`Row ${i}: missing 'filename' column.`);
        continue;
      }
      const file = indexedImages.get(pairingStem(filename));
      if (!file) {
        pairingErrors.push(`Row ${i}: no uploaded image matches "${filename}".`);
        continue;
      }
      matchedImages.add(file);
      if (file.size > MAX_IMAGE_BYTES) {
        rejectMatchedImage(file, "Image exceeds 10 MB. Upload a smaller image.");
        continue;
      }
      if (!ACCEPTED_MIME.has(file.type)) {
        rejectMatchedImage(file, `Image type ${file.type || "unknown"} is unsupported. Upload a JPEG, PNG, WebP, or HEIC image.`);
        continue;
      }
      const declaredCandidate = rowToDeclared(row);
      const parsed = DeclaredFieldsSchema.safeParse(declaredCandidate);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        rejectMatchedImage(
          file,
          `Manifest row ${i + 1} (${filename}): declared fields invalid (${issue.path.join(".")}: ${issue.message}). Correct the row and submit again.`,
        );
        continue;
      }
      const buf = await readFileBytes(file);
      items.push({
        index: items.length,
        filename,
        upload: uploadOf(file),
        imageBytes: buf,
        mime: file.type,
        declared: parsed.data,
      });
      pairs.push({ image: file.name, application: "manifest", stem: pairingStem(filename) });
    }
    const unnamedImages = imageFiles.filter((f) => !matchedImages.has(f));
    for (const file of unnamedImages) {
      skippedImages.push({ image: file.name, upload: uploadOf(file), reason: "unmatched" });
    }
    pairing = {
      mode: "manifest",
      totalItems: items.length,
      pairedCount: items.length,
      pairs,
      unpairedImages: unnamedImages.map((f) => f.name),
      unpairedApplications: [],
      ignored: [],
      submittedImages: imageFiles.length,
      skippedImages,
    };
  } else {
    // ─── Path 2: auto-pair by filename stem ──────────────────────────────
    const allFiles: File[] = [];
    for (const [, value] of form.entries()) {
      if (value instanceof File) allFiles.push(value);
    }
    if (allFiles.length === 0) {
      return NextResponse.json(
        { error: "No files provided. Upload images and application files together, or include a 'manifest' field." },
        { status: 400 },
      );
    }
    // ─── Inline-manifest detection (NEW 2026-05-12) ────────────────────────
    //
    // Before any filename-stem or content pairing, check if any of the
    // dropped application files is actually a MULTI-ROW MANIFEST (CSV
    // with N rows of {filename, fields...} or JSON array of N objects).
    // If so, expand it into per-image pairings — this is the user's
    // reported case of "12 images + 1 CSV containing all 12 → currently
    // fails with no-pairs-found". The expanded pairs land in
    // `pairResult.paired` exactly like a stem match, with
    // `source: "manifest-inline"` so the UI labels them correctly.
    //
    // Detection rules (see detect-manifest.ts):
    //   • CSV: > 1 data row → multi-row.
    //   • JSON: array of length > 1 → multi-row.
    // Single-row CSV/JSON falls through to the normal flow (filename or
    // content pair). Multi-row WITHOUT a recognisable `filename`-aliased
    // column also falls through (we can't safely match rows to images
    // without that signal — let content pairing try its weight).
    const allFiles_classified = allFiles.map((f) => ({
      file: f,
      kind: classifyFile(f),
    }));
    const candidateImages = allFiles_classified.filter((x) => x.kind === "image").map((x) => x.file);
    const candidateApps = allFiles_classified.filter((x) => x.kind === "application").map((x) => x.file);
    const inlineManifestPairs: Array<{
      imageFile: File;
      applicationFile: File;
      stem: string;
      source: "manifest-inline";
      cachedDeclared: Record<string, string>;
    }> = [];
    const orphanedManifestRows: string[] = [];
    const consumedAppsInManifestPath = new Set<File>();
    let inlineManifestImages: Map<string, File> | undefined;
    const declaredStems = new Set<string>();
    for (const appFile of candidateApps) {
      // Only CSV / JSON files can be manifests. Skip PDFs, DOCX, etc.
      const isCsv =
        appFile.type === "text/csv" ||
        appFile.type === "application/csv" ||
        appFile.name.toLowerCase().endsWith(".csv");
      const isJson =
        appFile.type === "application/json" ||
        appFile.type === "text/json" ||
        appFile.name.toLowerCase().endsWith(".json");
      if (!isCsv && !isJson) continue;
      let text: string;
      try {
        const buf = await readFileBytes(appFile);
        text = buf.toString("utf-8");
      } catch {
        continue;
      }
      const shape = isCsv ? detectCsvManifestShape(text) : detectJsonManifestShape(text);
      if (shape.kind !== "multi-row" || !shape.hasFilenameColumn || !shape.filenameColumn) {
        // Either not multi-row, or multi-row without a filename column
        // — fall through to normal pairing.
        continue;
      }
      if (!inlineManifestImages) {
        const indexedImages = indexManifestImages(candidateImages);
        if (indexedImages instanceof Response) return indexedImages;
        inlineManifestImages = indexedImages;
      }
      const filenameColumn = shape.filenameColumn;
      const filenames = shape.rows.map((row) => (row[filenameColumn] ?? "").trim());
      const duplicateKey = repeatedManifestStem(filenames, declaredStems);
      if (duplicateKey !== undefined) return rejectManifestStem(duplicateKey);
      let matched = false;
      for (let i = 0; i < shape.rows.length; i++) {
        const row = shape.rows[i]!;
        const rawFilename = filenames[i]!;
        if (!rawFilename) {
          orphanedManifestRows.push(
            `${appFile.name} row ${i + 1}: empty filename column.`,
          );
          continue;
        }
        const img = inlineManifestImages.get(pairingStem(rawFilename));
        if (!img) {
          orphanedManifestRows.push(
            `${appFile.name} row ${i + 1} (filename "${rawFilename}"): no matching image in this upload.`,
          );
          continue;
        }
        matched = true;
        inlineManifestPairs.push({
          imageFile: img,
          applicationFile: appFile,
          stem: pairingStem(img.name),
          source: "manifest-inline",
          cachedDeclared: row,
        });
      }
      if (matched) {
        consumedAppsInManifestPath.add(appFile);
      }
    }

    // Remove inline-manifest-paired images from the input set so the
    // existing pairByFilenameStem / pairByContent paths only see the
    // residual. Build a fresh allFiles list excluding manifest-consumed
    // apps + manifest-paired images.
    const consumedImagesInManifestPath = new Set(
      inlineManifestPairs.map((p) => p.imageFile),
    );
    const filesForStemPath = allFiles.filter(
      (f) =>
        !consumedAppsInManifestPath.has(f) &&
        !consumedImagesInManifestPath.has(f),
    );
    const pairResult = pairByFilenameStem(filesForStemPath);
    // Keep filename conflicts in the preview. Only unmatched names qualify for fallback.
    const { ambiguousImages } = pairResult;
    pairResult.unpairedImages = pairResult.unpairedImages.filter((img) => !ambiguousImages.has(img));
    // Splice manifest pairs back into the result.
    for (const p of inlineManifestPairs) {
      pairResult.paired.push({
        imageFile: p.imageFile,
        applicationFile: p.applicationFile,
        stem: p.stem,
        source: p.source,
      });
    }
    let pairingMode: PairingSummary["mode"] = inlineManifestImages
      ? "auto-inline-manifest"
      : "auto-stem";

    // Content-based fallback pairing. When filename stems don't fully
    // pair the upload (e.g. the reviewer dropped randomly-named files,
    // or the apps and images came from different export pipelines with
    // different conventions), extract a fingerprint from each unpaired
    // image and fuzzy-match against the parsed brand/class of each
    // unpaired application. Cost: one Gemini Flash Lite call per
    // unpaired image; only fires when stem pairing leaves anything
    // unpaired. User-explicit ask (2026-05-12): the system should
    // figure out which image goes with which app even on completely
    // randomly named files.
    if (
      pairResult.unpairedImages.length > 0 &&
      pairResult.unpairedApplications.length > 0 &&
      providerKey("GOOGLE_API_KEY")
    ) {
      try {
        const apiKey = providerKey("GOOGLE_API_KEY") ?? "";
        // Parse each unpaired app's fingerprint (brand_name +
        // class_type + abv_percent are enough to disambiguate). The
        // full parse is needed downstream anyway for the verify
        // path, but we don't double-buffer here: we parse them up
        // front, hold the parsed payloads in a map, and reuse them
        // in the loop below so each app file is read once.
        const parsedAppFingerprints: Array<{
          file: File;
          fingerprint: ApplicationFingerprint;
          // Stash the parsed payload so the per-pair loop below can
          // reuse it without re-parsing.
          parsed: Awaited<ReturnType<typeof parseApplication>>;
        }> = [];
        for (const app of pairResult.unpairedApplications) {
          try {
            const buf = await readFileBytes(app);
            const parsed = await parseApplication({
              buffer: buf,
              filename: app.name,
              mime: app.type,
              apiKey,
            });
            parsedAppFingerprints.push({
              file: app,
              fingerprint: {
                brand_name: parsed.fields.brand_name ?? null,
                class_type: parsed.fields.class_type ?? null,
                abv_percent: parsed.fields.abv_percent ?? null,
              },
              parsed,
            });
          } catch {
            // Best-effort: a broken app file just means no content
            // fingerprint; filename pairing already failed, so it
            // remains unpaired. Surface in pairingErrors below.
          }
        }
        // Extract a fingerprint from each unpaired image using a
        // bare Gemini Flash Lite call. Run in parallel — there are
        // typically a handful of unpaired items.
        const extractor = new GeminiFlashExtractor({ apiKey });
        const imageFingerprints: Array<{
          file: File;
          fingerprint: ImageFingerprint;
        }> = await Promise.all(
          pairResult.unpairedImages.map(async (img) => {
            try {
              const buf = await readFileBytes(img);
              const pre = await preprocessImage(buf);
              const result = await extractor.extract(pre.buffer);
              return {
                file: img,
                fingerprint: {
                  brand_name: result.fields.brand_name.value ?? null,
                  class_type: result.fields.class_type.value ?? null,
                  abv_percent: result.fields.abv_percent.value ?? null,
                },
              };
            } catch {
              return { file: img, fingerprint: {} };
            }
          }),
        );
        // Fuzzy-match.
        const contentPaired = pairByContent(
          imageFingerprints,
          parsedAppFingerprints.map((x) => ({
            file: x.file,
            fingerprint: x.fingerprint,
          })),
        );
        if (contentPaired.paired.length > 0) {
          pairingMode = "auto-stem+content";
          // Merge content pairs into the main pairing result so the
          // rest of the route can iterate over a single list.
          pairResult.paired.push(...contentPaired.paired);
          pairResult.unpairedImages = contentPaired.remainingImages;
          pairResult.unpairedApplications = contentPaired.remainingApplications;
          // For each content-paired item, stash the already-parsed
          // app payload in parsedAppCache so the per-pair loop below
          // doesn't re-parse the file. Keyed by the File reference;
          // the cache is request-local (declared at the top of POST).
          for (const hit of contentPaired.paired) {
            const stashed = parsedAppFingerprints.find(
              (p) => p.file === hit.applicationFile,
            );
            if (stashed) {
              parsedAppCache.set(hit.applicationFile, stashed.parsed);
            }
          }
          // Surface what was content-paired so the reviewer sees it.
          for (const hit of contentPaired.paired) {
            pairingWarnings.push(
              `${hit.imageFile.name} ↔ ${hit.applicationFile.name}: paired by CONTENT (filename stems didn't match; brand/class similarity score ${hit.score?.toFixed(2)}). Verify the pairing if the brand/class looks wrong.`,
            );
          }
        }
      } catch (err) {
        // Content pairing is best-effort. Any failure leaves the
        // filename-only pairing as the final result; the existing
        // unpaired list is what the reviewer sees.
        pairingErrors.push(
          `Content-pairing fallback failed: ${(err as Error).message}. Filenames are the only pairing signal.`,
        );
      }
    }

    // ─── Broadcast case (NEW 2026-05-12) ──────────────────────────────────
    //
    // If after inline-manifest + filename + content pairing, we still
    // have ≥ 2 unpaired images AND exactly 1 unpaired application file
    // AND that single app file is a single-product application (not a
    // multi-row manifest — those were already handled above), broadcast
    // the same parsed fields to every unpaired image. The reviewer
    // explicitly asked for this: "if one app file describes a single
    // product and N images are uploaded, the natural read is 'all N
    // labels are of that product; verify each against the same
    // declared fields.'" Surfaced as a warning so the operator can
    // reject it post-hoc.
    let broadcastFired = false;
    if (
      pairResult.unpairedImages.length >= 2 &&
      pairResult.unpairedApplications.length === 1
    ) {
      const broadcastApp = pairResult.unpairedApplications[0]!;
      try {
        const cached = parsedAppCache.get(broadcastApp);
        const parsed =
          cached ??
          (await parseApplication({
            buffer: await readFileBytes(broadcastApp),
            filename: broadcastApp.name,
            mime: broadcastApp.type,
            ...(providerKey("GOOGLE_API_KEY")
              ? { apiKey: providerKey("GOOGLE_API_KEY") }
              : {}),
          }));
        // Stash for reuse by the per-pair loop.
        parsedAppCache.set(broadcastApp, parsed);
        const n = pairResult.unpairedImages.length;
        for (const img of pairResult.unpairedImages) {
          pairResult.paired.push({
            imageFile: img,
            applicationFile: broadcastApp,
            stem: pairingStem(img.name),
            source: "manifest-broadcast",
          });
        }
        pairResult.unpairedImages = [];
        pairResult.unpairedApplications = [];
        broadcastFired = true;
        pairingMode = "auto-broadcast";
        pairingWarnings.push(
          `Single-application broadcast: "${broadcastApp.name}" applied to ${n} images (no filename matches, no manifest detected). If these images are NOT all of the same product, drop a multi-row CSV manifest or per-image application files instead.`,
        );
      } catch {
        // If the broadcast app itself won't parse, fall through to
        // the "no pairs" error below.
      }
    }

    for (const img of ambiguousImages) pairResult.unpairedImages.push(img);
    pairing = summarize(pairResult, pairingMode);
    const stemPathApps = filesForStemPath.filter((f) => classifyFile(f) === "application");
    pairing.submittedImages = candidateImages.length;
    for (const img of pairResult.unpairedImages) {
      const upload = uploadOf(img);
      if (!ambiguousImages.has(img)) {
        skippedImages.push({ image: img.name, upload, reason: "unmatched" });
      } else {
        skippedImages.push({
          image: img.name,
          upload,
          reason: "ambiguous",
          applications: competingApplications(img, stemPathApps).map((a) => a.name),
        });
      }
    }
    pairing.skippedImages = skippedImages;
    if (broadcastFired) {
      pairing.broadcast = true;
    }
    if (orphanedManifestRows.length > 0) {
      pairing.orphanedManifestRows = orphanedManifestRows;
      // Also surface each orphan as a non-fatal warning so the route's
      // `pairingWarnings` aggregator (rendered in the UI) shows them
      // inline next to the actual pairs.
      for (const o of orphanedManifestRows) {
        pairingWarnings.push(o);
      }
    }

    const conflicts = skippedImages.filter((x) => x.reason === "ambiguous");
    if (pairResult.paired.length === 0 && conflicts.length > 0) {
      const named = conflicts
        .map((x) => `${x.image} matches ${x.applications.join(", ")}`)
        .join("; ");
      return NextResponse.json(
        {
          error: `No image was verified. Each image needs exactly one matching application document. ${named}. Rename the files so each image matches one document, then submit again.`,
          pairing,
        },
        { status: 400 },
      );
    }
    if (pairResult.paired.length === 0) {
      return NextResponse.json(
        {
          error:
            "No image-application pairs found. The auto-pairer tried filename stems, then a multi-row manifest scan (CSV/JSON with a `filename` column), then brand/class content similarity — none yielded a match. Either include a `manifest` field, or upload each image alongside a matching application file.",
          pairing,
        },
        { status: 400 },
      );
    }
    if (pairResult.paired.length > MAX_BATCH_ITEMS) {
      return NextResponse.json(
        {
          error: `Batch exceeds maximum capacity (${MAX_BATCH_ITEMS} items).`,
          pairing,
        },
        { status: 413 },
      );
    }

    // Build a quick lookup from (imageFile → cached manifest row) so the
    // per-pair loop can use the inline-manifest row directly instead of
    // calling parseApplication on the whole multi-row file (which would
    // collapse all 12 rows down to row-0 for every pair).
    const inlineManifestRowsByImage = new Map<File, Record<string, string>>();
    for (const p of inlineManifestPairs) {
      inlineManifestRowsByImage.set(p.imageFile, p.cachedDeclared);
    }
    for (const { imageFile, applicationFile, stem: s, source } of pairResult.paired) {
      if (imageFile.size > MAX_IMAGE_BYTES) {
        rejectMatchedImage(imageFile, "Image exceeds 10 MB. Upload a smaller image.");
        continue;
      }
      if (!ACCEPTED_MIME.has(imageFile.type)) {
        rejectMatchedImage(imageFile, `Image type ${imageFile.type || "unknown"} is unsupported. Upload a JPEG, PNG, WebP, or HEIC image.`);
        continue;
      }
      // Three sources for the parsed declared fields:
      //   1. Inline manifest: the application file is a multi-row CSV/
      //      JSON; this pair's row was cached during the detection pass.
      //      Run it through rowToDeclared just like the explicit-manifest
      //      path does.
      //   2. Content-paired: parseApplication was already called for
      //      the fingerprint; reuse the cached payload.
      //   3. Stem-paired: parse the file fresh (PDF-vision auto-fallback
      //      applies when GOOGLE_API_KEY is configured).
      let parsed: Awaited<ReturnType<typeof parseApplication>>;
      const inlineRow = inlineManifestRowsByImage.get(imageFile);
      if (inlineRow) {
        parsed = {
          fields: rowToDeclared(inlineRow),
          source: applicationFile.name.toLowerCase().endsWith(".json")
            ? "json"
            : "csv",
          warnings: [],
          confidence: "medium",
        };
      } else {
        const cachedParsed = parsedAppCache.get(applicationFile);
        if (cachedParsed) {
          parsed = cachedParsed;
        } else {
          try {
            const appBuf = await readFileBytes(applicationFile);
            parsed = await parseApplication({
              buffer: appBuf,
              filename: applicationFile.name,
              mime: applicationFile.type,
              ...(providerKey("GOOGLE_API_KEY")
                ? { apiKey: providerKey("GOOGLE_API_KEY") }
                : {}),
            });
          } catch (err) {
            rejectMatchedImage(
              imageFile,
              `Could not read ${applicationFile.name}: ${(err as Error).message}. Check the document and submit again.`,
            );
            continue;
          }
        }
      }
      void source; // documented above; not used for control flow here.
      // The parser returns Partial<DeclaredFields>. Batch verify
      // requires the full set — anything missing fails closed.
      const validated = DeclaredFieldsSchema.safeParse(parsed.fields);
      if (!validated.success) {
        const issues = validated.error.issues
          .slice(0, 3)
          .map((iss) => iss.path.join(".") + ": " + iss.message)
          .join("; ");
        rejectMatchedImage(
          imageFile,
          `Matched application ${applicationFile.name} has invalid or missing fields (${issues}). Correct the application and submit again.`,
        );
        continue;
      }
      // When the application was parsed via the
      // scanned-PDF vision fallback, `parsed.confidence === "low"` and
      // the warnings list explains why. Surface that as a non-fatal
      // note so the operator sees in the response payload that this
      // row's declared values came from OCR-on-a-scan and should be
      // sanity-checked. Previously the batch route just consumed
      // `parsed.fields` and dropped the confidence + warnings on the
      // floor.
      if (parsed.confidence === "low" || parsed.warnings.length > 0) {
        pairingWarnings.push(
          `${imageFile.name} ↔ ${applicationFile.name}: application parsed at ${parsed.confidence} confidence (source: ${parsed.source}) — ${parsed.warnings.join(" / ") || "verify the declared values manually."}`,
        );
      }
      const buf = await readFileBytes(imageFile);
      items.push({
        index: items.length,
        filename: imageFile.name,
        upload: uploadOf(imageFile),
        imageBytes: buf,
        mime: imageFile.type,
        declared: validated.data,
      });
      // Stem already recorded in `pairing`; nothing else to add here.
      void s;
    }
  }

  skippedImages.sort((a, b) => a.upload - b.upload);
  if (items.length === 0) {
    return NextResponse.json(
      {
        error:
          "No valid (image, declared-fields) pairs after manifest parse.",
        pairingErrors,
        pairing,
      },
      { status: 400 },
    );
  }

  let job: ReturnType<typeof createBatch>;
  try {
    job = createBatch(items);
  } catch (err) {
    if (err instanceof BatchStoreFullError) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    throw err;
  }

  // ─── Inline batch processing (NEW 2026-05-13) ──────────────────────────
  //
  // The original design used a two-step flow: POST creates an in-memory
  // batch, GET /stream/[id] opens an SSE pipe to drain it. That works
  // beautifully on a single Node process but FAILS on Vercel serverless
  // — the POST and the SSE GET land on different function instances
  // (different cold/warm pools), and the in-memory Map isn't shared.
  // The SSE GET would 404 because `getBatch(id)` looks in the wrong
  // instance's store. The user hit this exact failure on production
  // 2026-05-13.
  //
  // Fix: process the whole batch inline in the POST handler and
  // return all results in one response. We lose the streaming-progress
  // UX, but the batch is bounded (≤ MAX_BATCH_ITEMS = ~100) and runs
  // with CONCURRENCY=2 (≤ ~50s for 100 items at ~3s each / 2 parallel)
  // — fits comfortably inside the 60s POST timeout configured in
  // vercel.json. The client renders the loading banner during the
  // wait; results pop in atomically when the response lands.
  //
  // The SSE endpoint stays in the codebase (`/stream/[id]`) for any
  // local-dev / single-process consumer that wants it, but the
  // production UI now consumes the inline results.
  // Concurrency scales with batch size up to a per-function ceiling.
  // Small batches (≤ MAX_INLINE_CONCURRENCY items) get fully-parallel
  // verification (one worker per item); larger batches cap at the
  // ceiling.
  //
  // Wave-15b: bumped 6 → 12 (configurable via INLINE_BATCH_CONCURRENCY
  // env var). The verifyLabel call is ~80% IO-bound on the Gemini
  // API; the local CPU work (sharp + Tesseract) completes in well
  // under 1s while the remote-API round-trip dominates the ~3s
  // end-to-end. Concurrent calls scale near-linearly until the
  // Gemini quota becomes the bottleneck — NOT the local CPU.
  //
  // Throughput math at concurrency 12:
  //   - 100-image batch: 100 ÷ 12 × 3s ≈ 25s (vs ~75s at the old 4)
  //   - 300-image batch: 300 ÷ 12 × 3s ≈ 75s — over the 60s POST
  //     window; the inline path caps at MAX_BATCH_ITEMS (≈100 by
  //     default, configurable via GEMINI_RPM_LIMIT). For larger
  //     ad-hoc batches the operator splits into 2-3 sequential
  //     batches OR boosts concurrency via the env override.
  //
  // Why 16 by default (wave-35j, was 12 since wave-15b):
  //  - 16 × ~13 calls/min/worker = ~210 calls/min sustained.
  //    Comfortable inside any paid Gemini tier (Tier 1 = 1000 RPM,
  //    Tier 2 = 2000+ RPM). At the FREE-tier (30 RPM) the operator
  //    should lower via env (INLINE_BATCH_CONCURRENCY=2 or less);
  //    the prototype isn't designed for free-tier use anyway.
  //  - Memory: ~16 × ~80 MB peak = ~1.3 GB. Wave-35j bumped
  //    `src/app/api/verify/batch/route.ts` from 1 GB → 2 GB in
  //    vercel.json so there's headroom for the bumped concurrency
  //    (and a safety margin for the OCR worker spike). The old
  //    1 GB limit was the bottleneck preventing this bump earlier.
  //  - Empirical: with server P50 of ~4.7 s per image
  //    (wave-35j N=3 probe), bumping C from 12 → 16 reduces
  //    100-image batch wall-clock from ⌈100/12⌉ × 4.7 s = 42 s
  //    to ⌈100/16⌉ × 4.7 s = 33 s, a ~21 % win. Smaller batches
  //    (≤ 16 items) see no change since concurrency clamps to
  //    `Math.min(MAX_INLINE_CONCURRENCY, job.items.length)`.
  //
  // Env-var override (`INLINE_BATCH_CONCURRENCY`) is the safety
  // valve: paid Tier 1+ operators can push to 24-50 without
  // redeploying; free-tier operators dial down.
  const INLINE_CONCURRENCY_DEFAULT = 16;
  const envOverride = Number(process.env.INLINE_BATCH_CONCURRENCY);
  const MAX_INLINE_CONCURRENCY =
    Number.isInteger(envOverride) && envOverride > 0 && envOverride <= 200
      ? envOverride
      : INLINE_CONCURRENCY_DEFAULT;
  const CONCURRENCY = Math.min(MAX_INLINE_CONCURRENCY, job.items.length);
  const startedAt = Date.now();
  let cursor = 0;
  async function pumpInline(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= job.items.length) return;
      const item = job.items[idx]!;
      item.status = "running";
      try {
        const result = await verifyLabelInline(item.imageBytes, item.declared);
        item.status = "done";
        item.result = result;
      } catch (err) {
        item.status = "error";
        item.error = (err as Error).message;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => pumpInline()));
  // Build the result rows in image-order.
  const results = job.items.map((item) => {
    if (item.status === "done" && item.result) {
      return {
        index: item.index,
        filename: item.filename,
        upload: item.upload,
        status: "done" as const,
        result: item.result,
      };
    }
    return {
      index: item.index,
      filename: item.filename,
      upload: item.upload,
      status: "error" as const,
      error: item.error ?? "Verification failed",
    };
  });
  const passed = results.filter((r) => r.status === "done" && r.result?.verdict === "pass").length;
  const failed = results.filter((r) => r.status === "done" && r.result?.verdict === "fail").length;
  const review = results.filter((r) => r.status === "done" && r.result?.verdict === "review").length;
  const errored = results.filter((r) => r.status === "error").length;
  // Release the in-memory job — it served its purpose for the inline
  // processing concurrency primitives; we don't keep it for SSE pickup.
  try { deleteBatch(job.id); } catch { /* already gone */ }

  return NextResponse.json({
    batchId: job.id,
    count: items.length,
    pairingErrors,
    pairingWarnings,
    pairing,
    inline: true,
    results,
    summary: { passed, failed, review, errored },
    elapsedMs: Date.now() - startedAt,
    // Wave-34 (concurrency display fix): surface the effective worker
    // concurrency the server ran for this batch so the UI's progress
    // copy can't drift from server behaviour. The client previously
    // hardcoded `2` in BatchProgress.tsx, which was correct for
    // wave-12 and stale by a factor of 6 after wave-15b bumped the
    // server default to 12. Returning the actual value used means
    // the two surfaces can never diverge again. Clamped to the
    // batch size (matches `Math.min(MAX_INLINE_CONCURRENCY,
    // job.items.length)` above).
    concurrency: CONCURRENCY,
  });
});

// Lazy import to keep the module graph shallow on cold-start.
async function verifyLabelInline(
  imageBytes: Buffer,
  declared: DeclaredFields,
): Promise<VerifyResponse> {
  const { verifyLabel } = await import("@/lib/verify");
  return verifyLabel(imageBytes, declared);
}

function indexManifestImages(files: File[]) {
  const images = new Map<string, File>();
  for (const file of files) {
    const key = pairingStem(file.name);
    if (images.has(key)) {
      return NextResponse.json(
        { error: `Uploaded images share the filename stem "${key}". Rename them with distinct stems. Select all files again.` },
        { status: 400 },
      );
    }
    images.set(key, file);
  }
  return images;
}

function repeatedManifestStem(filenames: string[], seen: Set<string>) {
  for (const filename of filenames) {
    if (!filename) continue;
    const key = pairingStem(filename);
    if (seen.has(key)) return key;
    seen.add(key);
  }
}

function rejectManifestStem(key: string) {
  return NextResponse.json(
    { error: `Manifest rows share the filename stem "${key}". Use a distinct stem for each row and submit again.` },
    { status: 400 },
  );
}
