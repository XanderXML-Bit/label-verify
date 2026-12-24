import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  // Saving only spares a later start the download, so OCR goes on without it.
  const part = `${file}.${process.pid}`;
  try {
    await mkdir(dir, { recursive: true });
    // Rename so a half-written file is never read. Tesseract accepts gzip.
    await writeFile(part, data);
    await rename(part, file);
  } catch (err) {
    console.warn(`[ocr] language file not saved: ${String(err)}`);
    await rm(part, { force: true }).catch(() => undefined);
  }
  return data;
}

// The worker opens its file by path, later. Give it the checked bytes in a new
// private folder, so a change to the saved copy cannot reach it. The caller
// removes the folder.
export async function languageDir(): Promise<string> {
  const data = await savedLanguage();
  const own = await mkdtemp(path.join(tmpdir(), "label-verify-ocr-"));
  try {
    await writeFile(path.join(own, "eng.traineddata"), data);
  } catch (err) {
    await rm(own, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return own;
}
