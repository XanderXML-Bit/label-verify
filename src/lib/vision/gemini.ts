import {
  GoogleGenerativeAI,
  SchemaType,
  type Schema,
} from "@google/generative-ai";
import type { Extractor, ExtractorContext, ExtractorResult } from "./types";
import { EXTRACTION_PROMPT, buildOcrHintSection } from "./prompt";
import {
  abortPromise,
  finishExtraction,
  type ApiKeyOptions,
  type Pricing,
} from "./shared";

// ─── Gemini structured-output schema ────────────────────────────────────────
//
// Google's Generative-AI SDK uses its own SchemaType enum (a JSON-schema
// subset). We translate the Zod schema below by hand once; if the Zod
// schema drifts, this object also needs updating — caught by the prompt
// hash (different schemaShape → different hash → benchmark CI fails).

function fieldWithConfidence(inner: Schema): Schema {
  return {
    type: SchemaType.OBJECT,
    properties: {
      value: { ...inner, nullable: true },
      confidence: { type: SchemaType.NUMBER },
    },
    required: ["value", "confidence"],
  };
}

const nullableString: Schema = { type: SchemaType.STRING, nullable: true };
const nullableBoolean: Schema = { type: SchemaType.BOOLEAN, nullable: true };

const RESPONSE_SCHEMA: Schema = {
  type: SchemaType.OBJECT,
  properties: {
    brand_name: fieldWithConfidence({ type: SchemaType.STRING }),
    class_type: fieldWithConfidence({ type: SchemaType.STRING }),
    abv_percent: fieldWithConfidence({ type: SchemaType.NUMBER }),
    net_contents: fieldWithConfidence({
      type: SchemaType.OBJECT,
      properties: {
        value: { type: SchemaType.NUMBER },
        // The SDK type wants `format: "enum"` here; the payload has always
        // omitted it, and this trial does not change what the API receives.
        unit: { type: SchemaType.STRING, enum: ["fl_oz", "ml", "L", "cl"] } as Schema,
      },
      required: ["value", "unit"],
    }),
    government_warning: fieldWithConfidence({
      type: SchemaType.OBJECT,
      properties: {
        raw_text: nullableString,
        prefix_text: nullableString,
        prefix_bbox: {
          type: SchemaType.OBJECT,
          nullable: true,
          properties: {
            x: { type: SchemaType.NUMBER },
            y: { type: SchemaType.NUMBER },
            width: { type: SchemaType.NUMBER },
            height: { type: SchemaType.NUMBER },
          },
          required: ["x", "y", "width", "height"],
        },
        prefix_appears_bold: nullableBoolean,
        prefix_appears_caps: nullableBoolean,
        body_appears_bold: nullableBoolean,
      },
      required: [
        "raw_text",
        "prefix_text",
        "prefix_bbox",
        "prefix_appears_bold",
        "prefix_appears_caps",
        "body_appears_bold",
      ],
    }),
    producer: fieldWithConfidence({
      type: SchemaType.OBJECT,
      properties: {
        name: nullableString,
        street: nullableString,
        city: nullableString,
        state: nullableString,
        postal_code: nullableString,
        country: nullableString,
      },
      required: ["name", "street", "city", "state", "postal_code", "country"],
    }),
    country_of_origin: fieldWithConfidence({ type: SchemaType.STRING }),
    alcohol_statement: nullableString,
  },
  required: [
    "brand_name",
    "class_type",
    "abv_percent",
    "net_contents",
    "government_warning",
    "producer",
    "country_of_origin",
    "alcohol_statement",
  ],
};

// Pricing per Google's published table (refresh if the SDK changes):
// Flash tier (2.0 + 2.5 flash): $0.075 / 1M input, $0.300 / 1M output.
// Pro tier (2.5-pro, <200K ctx): $1.25 / 1M input, $5.00 / 1M output.
const FLASH_PRICING: Pricing = { inputPer1M: 0.075, outputPer1M: 0.3 };
const PRO_PRICING: Pricing = { inputPer1M: 1.25, outputPer1M: 5.0 };

// The Flash, Flash-Full and Pro adapters differ only in default model and
// price. Each exported class is this class with those two fixed.
class GeminiExtractor implements Extractor {
  readonly id: string;
  readonly networkRequired = true;
  readonly modelVersion: string;
  private readonly genAI: GoogleGenerativeAI;

  constructor(
    private readonly errorTag: string,
    defaultModel: string,
    private readonly pricing: Pricing,
    opts: ApiKeyOptions,
  ) {
    if (!opts.apiKey) throw new Error(`${errorTag}: missing apiKey`);
    this.modelVersion = opts.modelVersion ?? defaultModel;
    this.id = `gemini:${this.modelVersion}`;
    this.genAI = new GoogleGenerativeAI(opts.apiKey);
  }

  async extract(
    image: Buffer,
    ctx?: ExtractorContext,
  ): Promise<ExtractorResult> {
    const start = performance.now();

    const model = this.genAI.getGenerativeModel({
      model: this.modelVersion,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0.0,
      },
    });

    // Vision-only in production: src/lib/verify.ts does not pass
    // `ctx.ocrText`, so the hint section is empty. The C1 "OCR-as-hint"
    // hypothesis was falsified in the bake-off (docs/MODEL-SELECTION.md
    // §4.3); benchmark mode can still re-enable it.
    const promptText = EXTRACTION_PROMPT + buildOcrHintSection(ctx?.ocrText);

    const result = await Promise.race([
      model.generateContent({
        contents: [
          {
            role: "user",
            parts: [
              { text: promptText },
              {
                inlineData: {
                  mimeType: "image/jpeg",
                  data: image.toString("base64"),
                },
              },
            ],
          },
        ],
      }),
      abortPromise(ctx?.signal),
    ]);

    const usage = result.response.usageMetadata;
    return finishExtraction({
      text: result.response.text(),
      errorTag: this.errorTag,
      start,
      modelId: this.id,
      modelVersion: this.modelVersion,
      inputTokens: usage?.promptTokenCount ?? 0,
      outputTokens: usage?.candidatesTokenCount ?? 0,
      pricing: this.pricing,
    });
  }
}

// ─── Gemini Flash extractor (T6 — gemini-3.1-flash-lite by default) ─────────
//
// Probe results (scripts/probe-gemini.ts, 2026-05-12):
//   gemini-3.1-flash-lite          ✓ available
//   gemini-3.1-flash-lite-preview  ✓ available
//   gemini-3.1-flash               ✗ 404 (only -preview, no GA name)
// `gemini-2.0-flash-001` was decommissioned for new users early-2026 and
// has been replaced. We default to 3.1-flash-lite for the "fast tier"
// because it (a) responds, (b) is current per the user's directive, and
// (c) has measured P50 ≈ 2 s on test-data-v2.
export class GeminiFlashExtractor extends GeminiExtractor {
  constructor(opts: ApiKeyOptions) {
    super("GeminiFlashExtractor", "gemini-3.1-flash-lite", FLASH_PRICING, opts);
  }
}

// ─── Gemini 2.5 Flash (full, not lite) — T6b ────────────────────────────────
//
// Same Flash pricing tier as T6. gemini-3.1-flash (no "-preview") returns
// 404 (probe 2026-05-12), so the "full Flash" tier pins the 2.5 generation
// until Google removes the preview gate on 3.1-flash.
export class GeminiFlashFullExtractor extends GeminiExtractor {
  constructor(opts: ApiKeyOptions) {
    super("GeminiFlashFullExtractor", "gemini-2.5-flash", FLASH_PRICING, opts);
  }
}

// ─── Gemini Pro — T6c ───────────────────────────────────────────────────────
//
// gemini-3.1-pro returns 404 and gemini-3.1-pro-preview works (probe
// 2026-05-12). The preview is the default because the user wants frontier;
// pass `modelVersion` to A/B against 2.5-pro.
export class GeminiProExtractor extends GeminiExtractor {
  constructor(opts: ApiKeyOptions) {
    super("GeminiProExtractor", "gemini-3.1-pro-preview", PRO_PRICING, opts);
  }
}
