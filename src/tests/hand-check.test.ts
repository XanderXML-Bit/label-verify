import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { verifyLabel } from "@/lib/verify";
import { validateGovernmentWarning } from "@/lib/validation/government-warning-validator";
import { SAMPLES } from "@/lib/samples";
import { OFFLINE_SAMPLE_FIELDS } from "@/lib/vision/offline-sample";
import type { DeclaredFields } from "@/lib/types";
import type { ExtractedFields, Extractor } from "@/lib/vision/types";

vi.mock("@/lib/ocr/tesseract", () => ({
  tesseractEngine: {
    id: "tesseract",
    run: async () => ({ text: "", words: [], confidence: 0, latencyMs: 0, engine: "tesseract" }),
  },
  warmupTesseract: async () => undefined,
}));

const declared = SAMPLES[0]!.declared;

async function check(
  change: (f: ExtractedFields) => void = () => {},
  application: DeclaredFields = declared,
) {
  const fields = structuredClone(OFFLINE_SAMPLE_FIELDS.pass);
  change(fields);
  const extractor: Extractor = {
    id: "mock",
    networkRequired: false,
    extract: async () => ({
      fields,
      rawOutput: fields,
      latencyMs: 1,
      modelId: "mock",
      modelVersion: "mock",
      promptHash: "mock",
      cost: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    }),
  };
  const image = await sharp({ create: { width: 100, height: 100, channels: 3, background: "#fff" } })
    .jpeg()
    .toBuffer();
  return verifyLabel(image, application, { extractor });
}

const warning = (f: ExtractedFields) => f.government_warning.value!;

describe("hand check for type size and weight", () => {
  it("is offered for a matching label, which stays in review", async () => {
    const result = await check();
    expect(result.verdict).toBe("review");
    expect(result.handCheck).toEqual({ minTypeMm: 2 });
  });

  it.each([
    [{ value: 200, unit: "ml" as const }, 1],
    [{ value: 3, unit: "L" as const }, 2],
    [{ value: 5, unit: "L" as const }, 3],
  ])("asks for the minimum that applies to %o", async (net_contents, minTypeMm) => {
    const result = await check(
      (f) => (f.net_contents.value = net_contents),
      { ...declared, net_contents },
    );
    expect(result.handCheck).toEqual({ minTypeMm });
  });

  it.each<[string, (f: ExtractedFields) => void, "fail" | "review"]>([
    ["changed warning wording", (f) => (warning(f).raw_text = "GOVERNMENT WARNING: Drink up."), "fail"],
    ["title-case prefix", (f) => (warning(f).prefix_text = "Government Warning:"), "fail"],
    ["prefix not bold", (f) => (warning(f).prefix_appears_bold = false), "fail"],
    ["bold not readable", (f) => (warning(f).prefix_appears_bold = null), "review"],
    ["body in bold", (f) => (warning(f).body_appears_bold = true), "review"],
    ["wrong alcohol content", (f) => (f.abv_percent.value = 9), "fail"],
    ["different class", (f) => (f.class_type.value = "Lager"), "review"],
    ["low-confidence read", (f) => (f.abv_percent.confidence = 0.4), "review"],
    ["a barely readable warning", (f) => (f.government_warning.confidence = 0.05), "review"],
    ["a poorly read warning", (f) => (f.government_warning.confidence = 0.25), "review"],
    ["a warning below the review threshold", (f) => (f.government_warning.confidence = 0.5), "review"],
  ])("is not offered for %s", async (_name, change, verdict) => {
    const result = await check(change);
    expect(result.verdict).toBe(verdict);
    expect(result.handCheck).toBeUndefined();
  });

  it("keeps the photo reading out of the response", async () => {
    const result = await check();
    expect(Object.keys(result.governmentWarning)).not.toContain("photoStatus");
    expect(Object.keys(result.governmentWarning)).not.toContain("photoBold");
  });

  it("names all three minimums when the container size is unknown", async () => {
    const gov = await validateGovernmentWarning({
      extracted: warning(structuredClone(OFFLINE_SAMPLE_FIELDS.pass)),
      declaredNetContents: { value: 12, unit: "fl_oz" },
      containerSizeUnknown: true,
    });
    expect(gov.reason).toMatch(/1 mm up to 237 mL, 2 mm up to 3 L, 3 mm above 3 L/);
  });
});
