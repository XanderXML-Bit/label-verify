import { ExtractedFieldsSchema, type ExtractorResult } from "./types";
import { getPromptHash } from "./prompt";

// Plumbing shared by the network adapters (Gemini, OpenAI, Anthropic,
// OpenRouter): the abort race, JSON parse + schema check, cost maths and
// the strict JSON schema the OpenAI-compatible endpoints receive.

/** Options every direct-SDK adapter accepts. */
export interface ApiKeyOptions {
  apiKey: string;
  modelVersion?: string;
}

/** USD per 1,000,000 tokens. */
export interface Pricing {
  inputPer1M: number;
  outputPer1M: number;
}

/** Appended to the prompt for models without a native JSON-schema mode. */
export const JSON_ONLY_SUFFIX = `

Your response MUST be a single JSON object matching the schema described
above. Output ONLY the JSON object — no prose before or after, no code
fences, no commentary. The first character of your response must be "{"
and the last character must be "}".`;

/** Rejects with an AbortError when `signal` aborts; never settles without one. */
export function abortPromise(signal: AbortSignal | undefined): Promise<never> {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) {
    return Promise.reject(new DOMException("aborted", "AbortError"));
  }
  return new Promise((_, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(new DOMException("aborted", "AbortError")),
      { once: true },
    );
  });
}

interface FinishArgs {
  /** The model's raw text, quoted in the not-JSON error. */
  text: string;
  /** Prefix for thrown errors, usually the class name. */
  errorTag: string;
  start: number;
  modelId: string;
  modelVersion: string;
  inputTokens: number;
  outputTokens: number;
  pricing: Pricing;
  /** Text to parse when it differs from `text` (OpenRouter strips wrappers). */
  jsonText?: string;
  /** Reshape the parsed JSON before validation (OpenRouter open-weight models). */
  coerce?: (parsed: unknown) => unknown;
}

/** Parse, validate and price one model response. */
export function finishExtraction(a: FinishArgs): ExtractorResult {
  const { text } = a;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(a.jsonText ?? text);
  } catch (err) {
    throw new Error(
      `${a.errorTag}: response was not JSON: ${(err as Error).message}\n` +
        `Raw response (first 500 chars): ${text.slice(0, 500)}`,
    );
  }

  const parsed = ExtractedFieldsSchema.safeParse(
    a.coerce ? a.coerce(parsedJson) : parsedJson,
  );
  if (!parsed.success) {
    throw new Error(
      `${a.errorTag}: schema validation failed: ${parsed.error.message}`,
    );
  }

  const latencyMs = performance.now() - a.start;
  const { inputTokens, outputTokens } = a;
  return {
    fields: parsed.data,
    rawOutput: parsedJson,
    latencyMs,
    modelId: a.modelId,
    modelVersion: a.modelVersion,
    promptHash: getPromptHash(),
    cost: {
      inputTokens,
      outputTokens,
      costUsd:
        (inputTokens / 1_000_000) * a.pricing.inputPer1M +
        (outputTokens / 1_000_000) * a.pricing.outputPer1M,
    },
  };
}

// ─── Strict JSON schema for OpenAI-compatible structured output ─────────────
//
// OpenAI strict mode (also honoured by OpenRouter's Gemini and GPT routes)
// needs `additionalProperties: false` on every object, every property listed
// in `required`, and nullability spelled as a `type` union. The field set
// mirrors ExtractedFieldsSchema in ./types.

type JsonSchemaObject = Record<string, unknown>;

const nullable = (type: string) => ({ type: [type, "null"] });

function fieldWithConfidence(inner: { type: string } & JsonSchemaObject): JsonSchemaObject {
  return {
    type: "object",
    properties: {
      value: { ...inner, type: [inner.type, "null"] },
      confidence: { type: "number" },
    },
    required: ["value", "confidence"],
    additionalProperties: false,
  };
}

export const OPENAI_RESPONSE_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    brand_name: fieldWithConfidence({ type: "string" }),
    class_type: fieldWithConfidence({ type: "string" }),
    abv_percent: fieldWithConfidence({ type: "number" }),
    net_contents: fieldWithConfidence({
      type: "object",
      properties: {
        value: { type: "number" },
        unit: { type: "string", enum: ["fl_oz", "ml", "L", "cl"] },
      },
      required: ["value", "unit"],
      additionalProperties: false,
    }),
    government_warning: fieldWithConfidence({
      type: "object",
      properties: {
        raw_text: nullable("string"),
        prefix_text: nullable("string"),
        prefix_bbox: {
          ...nullable("object"),
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
          additionalProperties: false,
        },
        prefix_appears_bold: nullable("boolean"),
        prefix_appears_caps: nullable("boolean"),
        body_appears_bold: nullable("boolean"),
      },
      required: [
        "raw_text",
        "prefix_text",
        "prefix_bbox",
        "prefix_appears_bold",
        "prefix_appears_caps",
        "body_appears_bold",
      ],
      additionalProperties: false,
    }),
    producer: fieldWithConfidence({
      type: "object",
      properties: {
        name: nullable("string"),
        street: nullable("string"),
        city: nullable("string"),
        state: nullable("string"),
        postal_code: nullable("string"),
        country: nullable("string"),
      },
      required: ["name", "street", "city", "state", "postal_code", "country"],
      additionalProperties: false,
    }),
    country_of_origin: fieldWithConfidence({ type: "string" }),
    alcohol_statement: nullable("string"),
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
  additionalProperties: false,
};
