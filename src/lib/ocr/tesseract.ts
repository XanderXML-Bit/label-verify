import { rm } from "node:fs/promises";
import { createWorker, type Worker } from "tesseract.js";
import type { OcrEngine, OcrResult, OcrWord } from "./index";
import { languageDir } from "./language";

/**
 * Lazy-loaded Tesseract worker. The first call pays the WASM warmup tax
 * (~1–1.8s on a Vercel function); subsequent calls share the warm worker.
 * `/api/warmup` hits this so the user does not pay the tax mid-verify.
 */
let workerPromise: Promise<Worker> | null = null;

// Rejects when a started worker's thread stops. Tesseract.js never settles the
// job that was running, so without this a check would wait for it.
const stopped = new WeakMap<Worker, Promise<never>>();

function watchThread(worker: Worker): void {
  // The thread is not in Tesseract.js's types.
  const thread = (worker as Worker & { worker?: NodeJS.EventEmitter }).worker;
  if (!thread) return;
  const gone = new Promise<never>((_, reject) => {
    // An unheard "error" event would end the server. "exit" follows it.
    thread.on("error", (err) => console.warn(`[ocr] ${String(err)}`));
    thread.once("exit", () => {
      // The thread is gone, so starting another one leaves nothing behind.
      workerPromise = null;
      reject(new Error("OCR worker stopped"));
    });
  });
  gone.catch(() => undefined);
  stopped.set(worker, gone);
}

function startWorker(dir: string): Promise<Worker> {
  // Without errorHandler, Tesseract.js throws where nothing can catch it. With
  // one, a failed start may never settle, so reject here.
  return new Promise<Worker>((resolve, reject) => {
    createWorker("eng", undefined, {
      // Read the checked file and nothing else: no download, no second copy.
      langPath: dir,
      cacheMethod: "none",
      gzip: false, // names the file; gzipped content is still unpacked
      errorHandler: reject,
      // Tesseract worker logs are noisy; suppress in prod by default.
      logger: () => undefined,
    }).then(resolve, reject);
  }).then((worker) => {
    watchThread(worker);
    return worker;
  }).finally(() =>
    // A folder left behind must not turn a working worker into a failed one.
    rm(dir, { recursive: true, force: true }).catch(() => undefined),
  );
}

function getWorker(): Promise<Worker> {
  // A failed download is forgotten, so the next check tries again. A
  // worker that fails to start stays failed: Tesseract.js gives no handle to
  // stop its thread, and every retry would leave another one running.
  workerPromise ??= languageDir()
    .catch((err: unknown) => {
      workerPromise = null;
      console.warn(`[ocr] ${String(err)}`);
      throw err;
    })
    .then(startWorker);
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
    const job = worker.recognize(image, {}, { blocks: true });
    const gone = stopped.get(worker);
    const { data } = await (gone ? Promise.race([job, gone]) : job);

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
