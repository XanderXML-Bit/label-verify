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
async function checkedLanguage(file: string): Promise<{ data: Buffer; downloaded: boolean }> {
  // A wrong or cut-off file makes Tesseract.js 7 crash, so check the saved
  // copy as well as the download.
  const saved = await readFile(file).catch(() => null);
  if (saved && isLanguageFile(saved)) return { data: saved, downloaded: false };

  const res = await fetch(LANGUAGE_URL, { signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`OCR language download failed: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if (!isLanguageFile(data)) {
    throw new Error("OCR language download failed: unexpected content");
  }
  return { data, downloaded: true };
}

// Saving only spares a later start the download, so OCR goes on without it.
async function saveLanguage(file: string, data: Buffer): Promise<void> {
  const part = `${file}.${process.pid}`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    // Rename so a half-written file is never read. Tesseract accepts gzip.
    await writeFile(part, data);
    await rename(part, file);
  } catch (err) {
    console.warn(`[ocr] language file not saved: ${String(err)}`);
    await rm(part, { force: true }).catch(() => undefined);
  }
}

// The worker opens its file by path, later. Give it the checked bytes in a new
// private folder, so a change to the saved copy cannot reach it. The caller
// removes the folder. It is written before the saved copy, so a nearly full
// temp folder goes to the file the worker needs.
export async function languageDir(): Promise<string> {
  const file = path.join(tmpdir(), "label-verify-ocr", "eng.traineddata");
  const { data, downloaded } = await checkedLanguage(file);
  const own = await mkdtemp(path.join(tmpdir(), "label-verify-ocr-"));
  try {
    await writeFile(path.join(own, "eng.traineddata"), data);
  } catch (err) {
    await rm(own, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  if (downloaded) await saveLanguage(file, data);
  return own;
}
