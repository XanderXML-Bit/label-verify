import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { FieldStatus } from "@/lib/matching";
import type { DeclaredFields } from "@/lib/types";
import type { GovernmentWarningCheck } from "@/lib/validation/government-warning";
import { verifyLabel } from "@/lib/verify";
import type { ExtractedFields, Extractor, NetContents } from "@/lib/vision/types";

vi.mock("@/lib/ocr/tesseract", () => ({
  tesseractEngine: {
    async run() {
      return { text: "", words: [], confidence: 0, latencyMs: 0, engine: "test" };
    },
  },
}));

vi.mock("@/lib/validation/government-warning-validator", () => {
  const pass = { status: "pass", confidence: 1 } as const;
  return {
    async validateGovernmentWarning(): Promise<GovernmentWarningCheck> {
      return {
        ...pass,
        subscores: { text: pass, caps: pass, bold: pass, size: pass },
      };
    },
  };
});

const producer = {
  name: "Synthetic Beverage Co.",
  street: "1 Test Street",
  city: "Asheville",
  state: "NC",
  postal_code: "28801",
  country: "USA",
};

const otherDeclarations = {
  brand_name: "Synthetic Beverage",
  class_type: "India Pale Ale",
  class_category: "beer",
  abv_percent: 6.4,
  producer,
  country_of_origin: "USA",
} satisfies Omit<DeclaredFields, "net_contents">;

const otherExtractions = {
  brand_name: { value: otherDeclarations.brand_name, confidence: 1 },
  class_type: { value: otherDeclarations.class_type, confidence: 1 },
  abv_percent: { value: otherDeclarations.abv_percent, confidence: 1 },
  producer: { value: producer, confidence: 1 },
  country_of_origin: { value: otherDeclarations.country_of_origin, confidence: 1 },
  government_warning: { value: null, confidence: 0 },
} satisfies Omit<ExtractedFields, "net_contents">;

const rounding = /^Rounding accepted:/;
const conversion = /^Unit conversion accepted:/;
const fluidOuncesToMl = /^Unit conversion accepted:.*\(354\.9 ml\).*\(355\.0 ml\)/;
const mismatch = /^Declared .* vs printed /;
const lowConfidence = /^Net contents match within rounding band but extractor confidence is low\.$/;

interface NetContentsCase {
  name: string;
  declared: NetContents;
  extracted: NetContents | null;
  extractionConfidence?: number;
  fieldStatus: FieldStatus;
  fieldConfidence?: number;
  verdict?: FieldStatus;
  passReason?: RegExp;
  reason?: RegExp;
  reviewReason?: RegExp;
}

// Expected outcomes come from the product bands in docs/TEST-STRATEGY.md and
// the net-contents confidence policy. Each row specifies the verdict directly.
const cases: NetContentsCase[] = [
  {
    name: "exact same-unit match",
    declared: { value: 12, unit: "fl_oz" },
    extracted: { value: 12, unit: "fl_oz" },
    fieldStatus: "pass",
  },
  {
    name: "exact cross-unit match",
    declared: { value: 75, unit: "cl" },
    extracted: { value: 0.75, unit: "L" },
    fieldStatus: "pass",
    passReason: conversion,
  },
  {
    name: "12 US fl oz rounds to 355 ml",
    declared: { value: 12, unit: "fl_oz" },
    extracted: { value: 355, unit: "ml" },
    fieldStatus: "pass",
    passReason: fluidOuncesToMl,
  },
  {
    name: "clear mismatch at low confidence",
    declared: { value: 12, unit: "fl_oz" },
    extracted: { value: 75, unit: "cl" },
    extractionConfidence: 0.699,
    fieldStatus: "fail",
    reason: mismatch,
  },
  {
    name: "truncation would fail at 1.4 ml",
    declared: { value: 200, unit: "ml" },
    extracted: { value: 198.6, unit: "ml" },
    fieldStatus: "pass",
    passReason: rounding,
  },
  {
    name: "1.5 ml is on the floor",
    declared: { value: 200, unit: "ml" },
    extracted: { value: 198.5, unit: "ml" },
    fieldStatus: "pass",
    passReason: rounding,
  },
  {
    name: "whole-ml rounding would pass at 1.6 ml",
    declared: { value: 20.04, unit: "cl" },
    extracted: { value: 198.8, unit: "ml" },
    fieldStatus: "fail",
    reason: mismatch,
  },
  {
    name: "7.4 ml is inside the proportional band",
    declared: { value: 1.5, unit: "L" },
    extracted: { value: 1492.6, unit: "ml" },
    fieldStatus: "pass",
    passReason: conversion,
  },
  {
    name: "7.5 ml is on the proportional band",
    declared: { value: 1.5, unit: "L" },
    extracted: { value: 1492.5, unit: "ml" },
    fieldStatus: "pass",
    passReason: conversion,
  },
  {
    name: "7.6 ml exceeds the proportional band",
    declared: { value: 1.5, unit: "L" },
    extracted: { value: 1492.4, unit: "ml" },
    fieldStatus: "fail",
    reason: mismatch,
  },
  {
    name: "larger extraction sets the allowance",
    declared: { value: 995, unit: "ml" },
    extracted: { value: 1, unit: "L" },
    fieldStatus: "pass",
    passReason: conversion,
  },
  {
    name: "converted match at 0.699 needs review",
    declared: { value: 12, unit: "fl_oz" },
    extracted: { value: 355, unit: "ml" },
    extractionConfidence: 0.699,
    fieldStatus: "review",
    reason: lowConfidence,
    reviewReason: /^Net contents returned REVIEW.*extractor confidence is low\.$/,
  },
  {
    name: "converted match at 0.70 passes",
    declared: { value: 12, unit: "fl_oz" },
    extracted: { value: 355, unit: "ml" },
    extractionConfidence: 0.70,
    fieldStatus: "pass",
    passReason: fluidOuncesToMl,
  },
  {
    name: "missing quantity sends label to review",
    declared: { value: 750, unit: "ml" },
    extracted: null,
    fieldStatus: "fail",
    fieldConfidence: 0,
    verdict: "review",
    reason: /^No net contents found on the label\.$/,
    reviewReason: /^The tool could not read Net contents in this photo\./,
  },
];

describe("verifyLabel net contents", () => {
  let image: Buffer;

  beforeAll(async () => {
    image = await sharp({
      create: { width: 100, height: 100, channels: 3, background: "#fff" },
    })
      .png()
      .toBuffer();
  });

  it.each(cases)("$name", async (testCase) => {
    const { declared, extracted, extractionConfidence = 0.95, fieldStatus } = testCase;
    const fields: ExtractedFields = {
      ...otherExtractions,
      net_contents: { value: extracted, confidence: extractionConfidence },
    };
    const extractor: Extractor = {
      id: "test:net-contents",
      networkRequired: false,
      async extract() {
        return {
          fields,
          rawOutput: fields,
          latencyMs: 0,
          modelId: "test:net-contents",
          modelVersion: "test",
          promptHash: "test",
          cost: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        };
      },
    };

    const result = await verifyLabel(
      image,
      { ...otherDeclarations, net_contents: declared },
      { extractor, preprocessOpts: { enlarge: false } },
    );

    const verdict = testCase.verdict ?? fieldStatus;
    expect(result).toMatchObject({
      verdict,
      requiresHumanReview: verdict === "review",
      imageQuality: "good",
      governmentWarning: { status: "pass" },
      fields: {
        brand_name: { status: "pass" },
        class_type: { status: "pass" },
        abv_percent: { status: "pass" },
        producer: { status: "pass" },
        country_of_origin: { status: "pass" },
      },
    });
    const { reason, passReason, ...comparison } = result.fields.net_contents;
    expect(comparison).toEqual({
      field: "net_contents",
      status: fieldStatus,
      expected: declared,
      actual: extracted,
      confidence: testCase.fieldConfidence ?? extractionConfidence,
    });
    expect(reason).toEqual(testCase.reason && expect.stringMatching(testCase.reason));
    expect(passReason).toEqual(testCase.passReason && expect.stringMatching(testCase.passReason));
    expect(result.reviewReasons).toEqual(
      testCase.reviewReason ? [expect.stringMatching(testCase.reviewReason)] : [],
    );
  });
});
