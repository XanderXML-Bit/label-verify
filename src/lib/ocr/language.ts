import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
async function savedLanguage(): Promise<Buffer> {
  const dir = path.join(tmpdir(), "label-verify-ocr");
  const file = path.join(dir, "eng.traineddata");
  // A wrong or cut-off file makes Tesseract.js 7 crash, so check the saved
  // copy as well as the download.
  const saved = await readFile(file).catch(() => null);
  if (saved && isLanguageFile(saved)) return saved;

  const res = await fetch(LANGUAGE_URL, { signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`OCR language download failed: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (!isLanguageFile(data)) {
    throw new Error("OCR language download failed: unexpected content");
  }
  await mkdir(dir, { recursive: true });
  // Rename so a half-written file is never read. Tesseract accepts gzip.
  await writeFile(`${file}.${process.pid}`, data);
  await rename(`${file}.${process.pid}`, file);
  return data;
}

// The worker opens its file by path, later. Give it the checked bytes in a new
// private folder, so a change to the saved copy cannot reach it. The caller
// removes the folder.
export async function languageDir(): Promise<string> {
  const data = await savedLanguage();
  const own = await mkdtemp(path.join(tmpdir(), "label-verify-ocr-"));
  await writeFile(path.join(own, "eng.traineddata"), data);
  return own;
}
