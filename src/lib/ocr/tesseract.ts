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

// Tesseract.js never settles a job when its thread stops, so each read in
// progress waits here to be told. A read takes itself off when it ends.
interface Thread {
  gone: boolean;
  waiting: Set<(err: Error) => void>;
}
const threads = new WeakMap<Worker, Thread>();

function watchThread(worker: Worker): void {
  // The thread is not in Tesseract.js's types.
  const thread = (worker as Worker & { worker?: NodeJS.EventEmitter }).worker;
  if (!thread) return;
  const state: Thread = { gone: false, waiting: new Set() };
  threads.set(worker, state);
  // An unheard "error" event would end the server. "exit" follows it.
  thread.on("error", (err) => console.warn(`[ocr] ${String(err)}`));
  thread.once("exit", () => {
    // The thread is gone, so starting another one leaves nothing behind.
    workerPromise = null;
    state.gone = true;
    for (const stop of state.waiting) stop(new Error("OCR worker stopped"));
    state.waiting.clear();
  });
}

async function read(worker: Worker, image: Buffer) {
  const state = threads.get(worker);
  if (state?.gone) throw new Error("OCR worker stopped");
  const job = worker.recognize(image, {}, { blocks: true });
  if (!state) return job;
  let stop: (err: Error) => void = () => undefined;
  const stopped = new Promise<never>((_, reject) => {
    stop = reject;
  });
  state.waiting.add(stop);
  try {
    return await Promise.race([job, stopped]);
  } finally {
    state.waiting.delete(stop);
  }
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
    const { data } = await read(worker, image);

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
