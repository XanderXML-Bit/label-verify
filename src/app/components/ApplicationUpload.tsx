"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { DeclaredFields } from "@/lib/types";
import type { ApplicationParserSource } from "@/lib/application/types";
import { OFFLINE_UPLOAD_BLOCKED, isOfflineDemoPage } from "@/lib/demo-copy";

// ─── ApplicationUpload ──────────────────────────────────────────────────────
//
// Accepts an application document (PDF / JSON / CSV / MD / TXT / image)
// and posts it to /api/application/parse. The parent then uses the
// returned partial DeclaredFields to prefill the editable form. The
// component is intentionally inert when no file is chosen — manual entry
// is still the fast path for a reviewer who has the seven fields in their
// head.
//
// Sources mirror the server's canonical `ApplicationParserSource` enum
// (`src/lib/application/types.ts`) so a `pdf-vision-fallback` response
// from the new PDF→vision auto-fallback path (2026-05-12) is typed
// correctly here without local-shape drift.

// HEIC/HEIF intentionally excluded — sharp builds shipped with Vercel
// don't include libheif and reject them with a confusing decode error.
// Users on iOS should set Camera → Formats → "Most Compatible" or
// re-export via Photos to a JPEG.
const ACCEPT_HINT =
  ".pdf,.json,.csv,.tsv,.md,.markdown,.txt,.jpg,.jpeg,.png,.webp,application/pdf,application/json,text/csv,text/plain,text/markdown,image/jpeg,image/png,image/webp";

const REJECTED_HEIC_TYPES = new Set(["image/heic", "image/heif"]);
const REJECTED_HEIC_EXTS = [".heic", ".heif"];

const SOURCE_LABEL: Record<ApplicationParserSource, string> = {
  txt: "plain text",
  md: "markdown",
  json: "JSON",
  csv: "CSV",
  "pdf-text": "PDF text",
  "pdf-vision-fallback": "scanned PDF (vision OCR fallback)",
  docx: "DOCX",
  "image-vision": "image (AI extraction)",
};

export function useApplicationUpload(onFields: (fields?: Partial<DeclaredFields>) => void) {
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const [status, setStatus] = useState<
    | { kind: "idle" }
    | { kind: "parsing"; filename: string; source: "picker" | "drop" }
    | {
        kind: "done";
        source: ApplicationParserSource;
        filename: string;
        warnings: string[];
      }
    | { kind: "error"; filename: string; message: string }
  >({ kind: "idle" });

  function clear() {
    active.current?.abort();
    setStatus({ kind: "idle" });
    onFields(undefined);
  }

  async function parse(file: File, imageFilename: string | undefined, source: "picker" | "drop") {
    clear();
    const request = new AbortController();
    active.current = request;
    // Offline demo: never send the document. The page normally cannot
    // reach this component in that mode (handleFiles stops first); this
    // keeps the component safe on its own.
    if (isOfflineDemoPage()) {
      setStatus({ kind: "error", filename: file.name, message: OFFLINE_UPLOAD_BLOCKED });
      return;
    }
    const lowerName = file.name.toLowerCase();
    if (
      REJECTED_HEIC_TYPES.has(file.type) ||
      REJECTED_HEIC_EXTS.some((ext) => lowerName.endsWith(ext))
    ) {
      setStatus({
        kind: "error",
        filename: file.name,
        message:
          "HEIC/HEIF images aren't supported by the server-side image library. Re-export the photo as JPEG or PNG (on iPhone: Settings → Camera → Formats → Most Compatible).",
      });
      return;
    }
    setStatus({ kind: "parsing", filename: file.name, source });
    try {
      const fd = new FormData();
      fd.append("file", file);
      // When the parent knows which image we're verifying, pass it so
      // the parser can pick the matching row out of a multi-row
      // manifest. Without this context a roster manifest dropped after
      // the image would fail to prefill correctly.
      if (imageFilename) fd.append("imageFilename", imageFilename);
      const resp = await fetch("/api/application/parse", {
        method: "POST",
        body: fd,
        signal: request.signal,
      });
      if (!resp.ok) {
        const body = (await resp.json().catch(() => null)) as { error?: string } | null;
        if (request.signal.aborted) return;
        setStatus({
          kind: "error",
          filename: file.name,
          message: body?.error || `HTTP ${resp.status}. Choose another file or enter the fields manually.`,
        });
        return;
      }
      const data = (await resp.json()) as {
        fields?: Partial<DeclaredFields>;
        source: ApplicationParserSource;
        warnings?: string[];
      };
      if (request.signal.aborted) return;
      if (!data.fields) throw new Error("The parser returned no fields. Choose another application file.");
      setStatus({
        kind: "done",
        source: data.source,
        filename: file.name,
        warnings: data.warnings ?? [],
      });
      onFields(data.fields);
    } catch (err) {
      if (request.signal.aborted) return;
      setStatus({
        kind: "error",
        filename: file.name,
        message: (err as Error).message,
      });
    }
  }

  return { status, parse, clear };
}

interface Props {
  readonly upload: ReturnType<typeof useApplicationUpload>;
  readonly imageFilename?: string;
}

export function ApplicationUpload({ upload, imageFilename }: Props) {
  const inputId = useId();
  const { status } = upload;
  function onChange(e: React.ChangeEvent<HTMLInputElement>): void {
    const file = e.target.files?.[0];
    if (file) {
      // Allow re-uploading the same file by clearing the input.
      void upload.parse(file, imageFilename, "picker");
      e.target.value = "";
    }
  }

  return (
    <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-900/40">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-label font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
            Application data (optional)
          </h3>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            Upload the COLA application as PDF, JSON, CSV, Markdown, plain
            text, or a photo of the form. We&apos;ll prefill the fields
            below — you can edit them before verifying.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <label
            htmlFor={inputId}
            className="inline-flex min-h-[44px] cursor-pointer items-center rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {status.kind === "done" ? "Replace file" : "Choose file…"}
          </label>
          <input
            id={inputId}
            type="file"
            accept={ACCEPT_HINT}
            disabled={status.kind === "parsing" && status.source === "picker"}
            onChange={onChange}
            className="sr-only"
          />
        </div>
      </div>

      {status.kind === "parsing" && (
        <p
          className="mt-3 text-sm text-slate-600 dark:text-slate-300"
          aria-live="polite"
        >
          Parsing <span className="font-mono">{status.filename}</span>…
        </p>
      )}

      {status.kind === "done" && (
        <div
          className="mt-3 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm dark:border-emerald-800/60 dark:bg-emerald-950/40"
          aria-live="polite"
        >
          <p className="font-medium text-emerald-900 dark:text-emerald-200">
            Parsed <span className="font-mono">{status.filename}</span> via{" "}
            {SOURCE_LABEL[status.source]}. Review and edit the fields below
            before verifying.
          </p>
          {status.warnings.length > 0 && (
            <ul className="mt-2 list-inside list-disc text-emerald-800 dark:text-emerald-300">
              {status.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <button
            type="button"
            onClick={upload.clear}
            className="mt-2 text-xs underline text-emerald-700 dark:text-emerald-300"
          >
            Clear
          </button>
        </div>
      )}

      {status.kind === "error" && (
        <div
          className="mt-3 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-700 dark:bg-red-950/60 dark:text-red-200"
        >
          <p className="font-medium">Application parse failed</p>
          <p role="alert" className="mt-0.5">
            Could not parse <span className="font-mono">{status.filename}</span>. {status.message}
          </p>
          <button
            type="button"
            onClick={upload.clear}
            className="mt-2 text-xs underline"
          >
            Try a different file
          </button>
        </div>
      )}
    </div>
  );
}
