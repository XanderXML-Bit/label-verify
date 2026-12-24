// A failed OCR language download must not stop the server, pass a label
// unchecked, or stick: the next check downloads again.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SAMPLES } from "@/lib/samples";
import { verifyLabel } from "@/lib/verify";
import { OfflineSampleExtractor } from "@/lib/vision/offline-sample";

let tmp: string;

beforeEach(() => {
  // An empty temp dir, so no earlier download is found.
  tmp = mkdtempSync(path.join(tmpdir(), "ocr-fail-"));
  vi.stubEnv("TMPDIR", tmp);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

it.each([
  ["the network fails", async () => Promise.reject(new TypeError("fetch failed"))],
  ["the server answers 503", async () => new Response("no", { status: 503 })],
  ["the server sends another page", async () => new Response("<html></html>")],
])("gives REVIEW and tries again when %s", async (_name, respond) => {
  const download = vi.fn(respond);
  vi.stubGlobal("fetch", download);
  const sample = SAMPLES[0]!;
  const image = readFileSync(path.join("public", sample.imageUrl));

  for (const attempt of [1, 2]) {
    const result = await verifyLabel(image, sample.declared, {
      extractor: new OfflineSampleExtractor("pass"),
      // OCR never gets the image here, so skip the slow upscale.
      preprocessOpts: { maxEdge: 400, enlarge: false },
    });
    expect(result.verdict).toBe("review");
    expect(download).toHaveBeenCalledTimes(attempt);
  }
  expect(existsSync(path.join(tmp, "label-verify-ocr", "eng.traineddata"))).toBe(false);
});

it("does not use a saved file with the wrong content", async () => {
  mkdirSync(path.join(tmp, "label-verify-ocr"));
  writeFileSync(path.join(tmp, "label-verify-ocr", "eng.traineddata"), "<html></html>");
  const download = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
  vi.stubGlobal("fetch", download);
  const { warmupTesseract } = await import("@/lib/ocr/tesseract");

  await expect(warmupTesseract()).rejects.toThrow("fetch failed");
  expect(download).toHaveBeenCalledTimes(1);
});
