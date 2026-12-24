import OpenAI from "openai";
import type { Extractor, ExtractorContext, ExtractorResult } from "./types";
import { EXTRACTION_PROMPT, buildOcrHintSection } from "./prompt";
import {
  JSON_ONLY_SUFFIX,
  OPENAI_RESPONSE_SCHEMA,
  abortPromise,
  finishExtraction,
  type Pricing,
} from "./shared";

// ─── OpenRouter extractor ───────────────────────────────────────────────────
//
// OpenRouter (https://openrouter.ai) proxies dozens of providers behind an
// OpenAI-compatible REST API. Pointing the `openai` SDK at its base URL
// reaches models whose direct SDKs lag behind, without a new dependency.
//
// Design notes:
//   1. The caller supplies `pricing`, because OpenRouter's per-model rates
//      change more often than the app's release cycle.
//   2. Gemini and GPT routes honour `response_format.json_schema` with
//      `strict: true`. Open-weight models often ignore it and return prose,
//      so for them (`structuredOutput: false`) we add a JSON-only prompt
//      suffix and rely on zod to validate.
//   3. `modelSlug` is OpenRouter's `provider/model-name` identifier.
//   4. modelId is `openrouter:<modelSlug>`, so bench reports show the route.

/** Kept as a named export for callers that already import it. */
export type OpenRouterPricing = Pricing;

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface OpenRouterExtractorOptions {
  apiKey: string;
  /** Provider-prefixed model slug, e.g. "google/gemini-3-pro-preview". */
  modelSlug: string;
  /** Per-token pricing supplied by the caller. */
  pricing: OpenRouterPricing;
  /** Pinned model version recorded in results. Defaults to `modelSlug`. */
  modelVersion?: string;
  /**
   * Whether the upstream model supports OpenAI-style JSON-schema strict
   * mode. Defaults to false (worst case: prose and a JSON-parse error,
   * not a 400).
   */
  structuredOutput?: boolean;
  /**
   * Optional HTTP-Referer and X-Title headers for OpenRouter's leaderboards.
   * Off by default so install URLs do not reach a third-party dashboard.
   */
  appReferer?: string;
  appTitle?: string;
}

export class OpenRouterExtractor implements Extractor {
  readonly id: string;
  readonly networkRequired = true;
  readonly modelSlug: string;
  readonly modelVersion: string;
  private readonly client: OpenAI;
  private readonly pricing: OpenRouterPricing;
  private readonly structuredOutput: boolean;

  constructor(opts: OpenRouterExtractorOptions) {
    if (!opts.apiKey) throw new Error("OpenRouterExtractor: missing apiKey");
    if (!opts.modelSlug)
      throw new Error("OpenRouterExtractor: missing modelSlug");
    this.modelSlug = opts.modelSlug;
    this.modelVersion = opts.modelVersion ?? opts.modelSlug;
    this.id = `openrouter:${this.modelSlug}`;
    this.pricing = opts.pricing;
    this.structuredOutput = opts.structuredOutput ?? false;

    const defaultHeaders: Record<string, string> = {};
    if (opts.appReferer) defaultHeaders["HTTP-Referer"] = opts.appReferer;
    if (opts.appTitle) defaultHeaders["X-Title"] = opts.appTitle;

    this.client = new OpenAI({
      apiKey: opts.apiKey,
      baseURL: OPENROUTER_BASE_URL,
      defaultHeaders:
        Object.keys(defaultHeaders).length > 0 ? defaultHeaders : undefined,
    });
  }

  async extract(
    image: Buffer,
    ctx?: ExtractorContext,
  ): Promise<ExtractorResult> {
    const start = performance.now();
    const promptText =
      EXTRACTION_PROMPT +
      buildOcrHintSection(ctx?.ocrText) +
      (this.structuredOutput ? "" : JSON_ONLY_SUFFIX);
    const signal = ctx?.signal;
    const imageDataUrl = `data:image/jpeg;base64,${image.toString("base64")}`;

    // `stream: false` makes the SDK overload return the non-streaming type.
    const response = await Promise.race([
      this.client.chat.completions.create(
        {
          model: this.modelSlug,
          temperature: 0,
          stream: false,
          ...(this.structuredOutput
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: {
                    name: "extracted_label_fields",
                    strict: true,
                    schema: OPENAI_RESPONSE_SCHEMA,
                  },
                } as const,
              }
            : {}),
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: promptText },
                {
                  type: "image_url",
                  image_url: { url: imageDataUrl, detail: "high" },
                },
              ],
            },
          ],
        },
        signal ? { signal } : {},
      ),
      abortPromise(signal),
    ]);

    const errorTag = `OpenRouterExtractor[${this.modelSlug}]`;
    const text = response.choices[0]?.message.content ?? "";
    if (!text) {
      throw new Error(`${errorTag}: empty response from model`);
    }

    return finishExtraction({
      text,
      // Even under strict json_schema some upstreams wrap output in ```json
      // fences (Gemini) or leading prose (Pixtral, Llama).
      jsonText: stripJsonWrappers(text),
      // Open-weight models often return a flat object instead of the
      // `{ value, confidence }` envelope; reshape before validation.
      coerce: coerceToExtractedFieldsShape,
      errorTag,
      start,
      modelId: this.id,
      modelVersion: this.modelVersion,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      pricing: this.pricing,
    });
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

/**
 * Strip code fences and a short prose preamble around model JSON output.
 * If no clear object boundary is found, return the trimmed text so the
 * parse error stays informative.
 */
function stripJsonWrappers(text: string): string {
  let s = text.trim();
  if (s.startsWith("```")) {
    const fenceEnd = s.indexOf("\n");
    if (fenceEnd > 0) s = s.slice(fenceEnd + 1);
    if (s.endsWith("```")) s = s.slice(0, -3);
    s = s.trim();
  }
  const firstBrace = s.indexOf("{");
  const lastBrace = s.lastIndexOf("}");
  if (firstBrace > 0 && lastBrace > firstBrace) {
    s = s.slice(firstBrace, lastBrace + 1);
  }
  return s;
}

// ─── Open-weight envelope coercion ─────────────────────────────────────────
//
// Rather than fail the whole call (which the bake-off reads as "0 %
// accurate"), we coerce a flat shape into the envelope. Coercion is lossy:
// confidence defaults to 0.6 when the model did not report one, and missing
// values get confidence 0. verifyLabel routes anything under
// REVIEW_CONFIDENCE_THRESHOLD to REVIEW, so these rows still defer.

type Obj = Record<string, unknown>;

type ScalarKey = "brand_name" | "class_type" | "abv_percent" | "country_of_origin";
type SubShapeKey = "net_contents" | "producer" | "government_warning";

const SCALAR_KEYS: readonly ScalarKey[] = [
  "brand_name",
  "class_type",
  "abv_percent",
  "country_of_origin",
];

// Output key order matches ExtractedFieldsSchema.
const FIELD_KEYS: readonly (ScalarKey | SubShapeKey)[] = [
  "brand_name",
  "class_type",
  "abv_percent",
  "net_contents",
  "government_warning",
  "producer",
  "country_of_origin",
];

const PRODUCER_KEYS = ["name", "street", "city", "state", "postal_code", "country"] as const;

const DEFAULT_CONFIDENCE = 0.6;

const isObj = (v: unknown): v is Obj =>
  v != null && typeof v === "object" && !Array.isArray(v);

const isScalarKey = (k: ScalarKey | SubShapeKey): k is ScalarKey =>
  (SCALAR_KEYS as readonly string[]).includes(k);

function coerceToExtractedFieldsShape(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  return {
    ...Object.fromEntries(FIELD_KEYS.map((key) => [key, coerceField(key, raw[key])])),
    alcohol_statement: stringOrNull(raw.alcohol_statement),
  };
}

function coerceField(
  key: ScalarKey | SubShapeKey,
  v: unknown,
): { value: unknown; confidence: number } {
  // Match the envelope on the `confidence` key: net_contents' own
  // `{ value, unit }` would otherwise look like one.
  const envelope = isObj(v) && "value" in v && "confidence" in v ? v : null;

  if (isScalarKey(key)) {
    return envelope
      ? { value: envelope.value, confidence: confidenceOf(envelope) }
      : { value: v ?? null, confidence: v == null ? 0 : DEFAULT_CONFIDENCE };
  }
  if (envelope) {
    // A correct outer envelope can still hold a scalar inner value, as in
    // `{ value: 12, unit: "fl_oz", confidence: 0.8 }`. Then the whole
    // object minus `confidence` is the flat sub-shape (code review #8).
    const { confidence: _c, ...flat } = envelope;
    void _c;
    return {
      value: ensureSubShape(key, isObj(envelope.value) ? envelope.value : flat),
      confidence: confidenceOf(envelope),
    };
  }
  if (isObj(v)) {
    return { value: ensureSubShape(key, v), confidence: DEFAULT_CONFIDENCE };
  }
  // A string or scalar where a sub-object belongs: fail this field, not
  // the row. The empty shape is all-null, or null for net_contents.
  return { value: ensureSubShape(key, {}), confidence: 0 };
}

function confidenceOf(envelope: Obj): number {
  return typeof envelope.confidence === "number" ? envelope.confidence : DEFAULT_CONFIDENCE;
}

const stringOrNull = (v: unknown) => (typeof v === "string" ? v : null);
const booleanOrNull = (v: unknown) => (typeof v === "boolean" ? v : null);

// net_contents needs value and unit; null marks it "missing" for the scorer.
function ensureSubShape(key: SubShapeKey, r: Obj): unknown {
  if (key === "government_warning") {
    return {
      raw_text: stringOrNull(r.raw_text),
      prefix_text: stringOrNull(r.prefix_text),
      prefix_bbox: bboxOf(r.prefix_bbox),
      prefix_appears_bold: booleanOrNull(r.prefix_appears_bold),
      prefix_appears_caps: booleanOrNull(r.prefix_appears_caps),
      body_appears_bold: booleanOrNull(r.body_appears_bold),
    };
  }
  if (key === "producer") {
    return Object.fromEntries(PRODUCER_KEYS.map((k) => [k, stringOrNull(r[k])]));
  }
  if (typeof r.value === "number" && typeof r.unit === "string") {
    return { value: r.value, unit: r.unit };
  }
  return null;
}

// Claude returns prefix_bbox as [x, y, w, h]; Gemini and GPT return the
// { x, y, width, height } object. Accept both.
function bboxOf(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.length === 4 && raw.every((n) => typeof n === "number")
      ? { x: raw[0], y: raw[1], width: raw[2], height: raw[3] }
      : null;
  }
  return isObj(raw) ? raw : null;
}
