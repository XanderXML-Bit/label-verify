import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorker, type Worker } from "tesseract.js";
import type { OcrEngine, OcrResult, OcrWord } from "./index";

/**
 * Lazy-loaded Tesseract worker. The first call pays the WASM warmup tax
 * (~1–1.8s on a Vercel function); subsequent calls share the warm worker.
 * `/api/warmup` hits this so the user does not pay the tax mid-verify.
 */
let workerPromise: Promise<Worker> | null = null;

// The file Tesseract.js would download by itself, pinned to one version.
const LANGUAGE_URL =
  "https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int/eng.traineddata.gz";
const LANGUAGE_SHA256 =
  "45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91";

function isLanguageFile(data: Buffer): boolean {
  return createHash("sha256").update(data).digest("hex") === LANGUAGE_SHA256;
}

// Download here, not inside the worker: a failure is then an ordinary
// rejection, and no worker thread is started that we could not stop.
async function languageDir(): Promise<string> {
  const dir = path.join(tmpdir(), "label-verify-ocr");
  const file = path.join(dir, "eng.traineddata");
  // A wrong or cut-off file makes Tesseract.js 7 crash, so check the saved
  // copy as well as the download.
  const saved = await readFile(file).catch(() => null);
  if (!saved || !isLanguageFile(saved)) {
    const res = await fetch(LANGUAGE_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`OCR language download failed: HTTP ${res.status}`);
    const data = Buffer.from(await res.arrayBuffer());
    if (!isLanguageFile(data)) {
      throw new Error("OCR language download failed: unexpected content");
    }
    await mkdir(dir, { recursive: true });
    // Rename so a half-written file is never read. Tesseract accepts gzip.
    await writeFile(`${file}.${process.pid}`, data);
    await rename(`${file}.${process.pid}`, file);
  }
  return dir;
}

async function startWorker(): Promise<Worker> {
  const cachePath = await languageDir();
  // Without errorHandler, Tesseract.js throws where nothing can catch it and
  // the process exits. With one, a failed start never settles, so reject here.
  return new Promise<Worker>((resolve, reject) => {
    createWorker("eng", undefined, {
      cachePath,
      errorHandler: reject,
      // Tesseract worker logs are noisy; suppress in prod by default.
      logger: () => undefined,
    }).then(resolve, reject);
  });
}

function getWorker(): Promise<Worker> {
  workerPromise ??= startWorker().catch((err: unknown) => {
    workerPromise = null; // the next check tries again
    console.warn(`[ocr] worker start failed: ${String(err)}`);
    throw err;
  });
  return workerPromise;
}

export const tesseractEngine: OcrEngine = {
  id: "tesseract",
  async run(image: Buffer, signal?: AbortSignal): Promise<OcrResult> {
    const start = performance.now();
    if (signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    const worker = await getWorker();
    const { data } = await worker.recognize(image, {}, { blocks: true });

    const recognizedWords = (data.blocks ?? []).flatMap((block) =>
      block.paragraphs.flatMap((paragraph) =>
        paragraph.lines.flatMap((line) => line.words),
      ),
    );
    const words: OcrWord[] = recognizedWords.map((word) => {
      // Missing bold metadata lets the validator estimate bold from stroke width.
      const fontBold =
        "is_bold" in word && typeof word.is_bold === "boolean"
          ? word.is_bold
          : undefined;
      return {
        text: word.text,
        bbox: {
          x: word.bbox.x0,
          y: word.bbox.y0,
          width: word.bbox.x1 - word.bbox.x0,
          height: word.bbox.y1 - word.bbox.y0,
        },
        confidence: word.confidence / 100,
        fontBold,
      };
    });

    return {
      text: data.text,
      words,
      confidence: data.confidence / 100,
      latencyMs: performance.now() - start,
      engine: "tesseract",
    };
  },
};

/** Eagerly initialize the Tesseract worker — used by `/api/warmup`. */
export async function warmupTesseract(): Promise<void> {
  await getWorker();
}
