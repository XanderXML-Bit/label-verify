import OpenAI from "openai";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import type { Extractor, ExtractorContext, ExtractorResult } from "./types";
import { EXTRACTION_PROMPT, buildOcrHintSection } from "./prompt";
import {
  OPENAI_RESPONSE_SCHEMA,
  abortPromise,
  finishExtraction,
  type ApiKeyOptions,
  type Pricing,
} from "./shared";

// GPT-4o-mini (T4) and GPT-4o-full (T4b) differ only in default model and
// price. Each exported class is this class with those two fixed.
class OpenAIExtractor implements Extractor {
  readonly id: string;
  readonly networkRequired = true;
  readonly modelVersion: string;
  private readonly client: OpenAI;

  constructor(
    private readonly errorTag: string,
    defaultModel: string,
    private readonly pricing: Pricing,
    opts: ApiKeyOptions,
  ) {
    if (!opts.apiKey) throw new Error(`${errorTag}: missing apiKey`);
    this.modelVersion = opts.modelVersion ?? defaultModel;
    this.id = `openai:${this.modelVersion}`;
    this.client = new OpenAI({ apiKey: opts.apiKey });
  }

  async extract(
    image: Buffer,
    ctx?: ExtractorContext,
  ): Promise<ExtractorResult> {
    const start = performance.now();

    // If OCR text was ready in time we include it; otherwise the C1
    // combined path silently degrades to T4.
    const promptText = EXTRACTION_PROMPT + buildOcrHintSection(ctx?.ocrText);
    const signal = ctx?.signal;
    const imageDataUrl = `data:image/jpeg;base64,${image.toString("base64")}`;

    // GPT-5 series (probed 2026-05-12) rejects non-default `temperature`.
    // No token cap is set for any model: the strict schema bounds the
    // response, and the GPT-5 reasoning tier can need the headroom.
    const isGpt5 = /^gpt-5(\b|[._-])/i.test(this.modelVersion);
    const createParams: ChatCompletionCreateParamsNonStreaming = {
      model: this.modelVersion,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "extracted_label_fields",
          strict: true,
          schema: OPENAI_RESPONSE_SCHEMA,
        },
      },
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
      ...(isGpt5 ? {} : { temperature: 0 }),
    };

    const response = await Promise.race([
      this.client.chat.completions.create(createParams, signal ? { signal } : {}),
      abortPromise(signal),
    ]);

    const text = response.choices[0]?.message.content ?? "";
    if (!text) {
      throw new Error(`${this.errorTag}: empty response from model`);
    }

    return finishExtraction({
      text,
      errorTag: this.errorTag,
      start,
      modelId: this.id,
      modelVersion: this.modelVersion,
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      pricing: this.pricing,
    });
  }
}

// ─── GPT-4o-mini extractor (T4) ─────────────────────────────────────────────
//
// User directive (2026-05-12): default to the GPT-5 nano tier. Rates are the
// published gpt-5-nano rates as of that date; gpt-4o-mini was $0.150 / $0.600
// per 1M if you pin it. Rates feed the USD-per-1k extrapolation only.
export class GPT4oMiniExtractor extends OpenAIExtractor {
  constructor(opts: ApiKeyOptions) {
    super("GPT4oMiniExtractor", "gpt-5-nano", { inputPer1M: 0.05, outputPer1M: 0.4 }, opts);
  }
}

// ─── GPT-4o (full) extractor (T4b) ──────────────────────────────────────────
//
// User directive (2026-05-12): default the "full / dear / smartest" OpenAI
// tier to GPT-5. gpt-4o full was $2.50 / $10 per 1M if you pin it. Refresh
// against the current rate card before relying on the bench USD column.
export class GPT4oFullExtractor extends OpenAIExtractor {
  constructor(opts: ApiKeyOptions) {
    super("GPT4oFullExtractor", "gpt-5", { inputPer1M: 1.25, outputPer1M: 10 }, opts);
  }
}
