import Anthropic from "@anthropic-ai/sdk";
import type { Extractor, ExtractorContext, ExtractorResult } from "./types";
import { EXTRACTION_PROMPT, buildOcrHintSection } from "./prompt";
import {
  JSON_ONLY_SUFFIX,
  abortPromise,
  finishExtraction,
  type ApiKeyOptions,
  type Pricing,
} from "./shared";

// ─── Claude extractors ──────────────────────────────────────────────────────
//
// The Anthropic Messages API has no native JSON-schema response mode, so we
// repeat the shape requirement in a prompt suffix, parse the first text
// block as JSON, and validate it with ExtractedFieldsSchema.

// The structured response fits in ~600 tokens; 2048 gives headroom for long
// Government Warnings on novelty labels without runaway.
const MAX_OUTPUT_TOKENS = 2048;

// Sonnet, Haiku and Opus differ only in default model and price. Each
// exported class is this class with those two fixed.
class ClaudeExtractor implements Extractor {
  readonly id: string;
  readonly networkRequired = true;
  readonly modelVersion: string;
  private readonly client: Anthropic;

  constructor(
    private readonly errorTag: string,
    defaultModel: string,
    private readonly pricing: Pricing,
    opts: ApiKeyOptions,
  ) {
    if (!opts.apiKey) throw new Error(`${errorTag}: missing apiKey`);
    this.modelVersion = opts.modelVersion ?? defaultModel;
    this.id = `anthropic:${this.modelVersion}`;
    this.client = new Anthropic({ apiKey: opts.apiKey });
  }

  async extract(
    image: Buffer,
    ctx?: ExtractorContext,
  ): Promise<ExtractorResult> {
    const start = performance.now();
    const promptText =
      EXTRACTION_PROMPT + buildOcrHintSection(ctx?.ocrText) + JSON_ONLY_SUFFIX;
    const signal = ctx?.signal;

    // Keep the API version that accepts the current sampling parameters.
    const body: Anthropic.MessageCreateParamsNonStreaming & { temperature: 0 } = {
      model: this.modelVersion,
      max_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/jpeg",
                data: image.toString("base64"),
              },
            },
            { type: "text", text: promptText },
          ],
        },
      ],
    };

    const response = await Promise.race([
      this.client.messages.create(body, {
        headers: { "anthropic-version": "2023-06-01" },
        ...(signal ? { signal } : {}),
      }),
      abortPromise(signal),
    ]);

    // For our prompt we expect exactly one text block.
    const textBlock = response.content.find((b) => b.type === "text");
    if (textBlock?.type !== "text") {
      throw new Error(`${this.errorTag}: no text block in response content`);
    }

    return finishExtraction({
      text: textBlock.text,
      errorTag: this.errorTag,
      start,
      modelId: this.id,
      modelVersion: this.modelVersion,
      get inputTokens() {
        return response.usage.input_tokens;
      },
      get outputTokens() {
        return response.usage.output_tokens;
      },
      pricing: this.pricing,
    });
  }
}

// Sonnet 4.6: $3 / 1M input, $15 / 1M output.
export class ClaudeSonnetExtractor extends ClaudeExtractor {
  constructor(opts: ApiKeyOptions) {
    super("ClaudeSonnetExtractor", "claude-sonnet-4-6", { inputPer1M: 3, outputPer1M: 15 }, opts);
  }
}

// T5b, Anthropic's fast tier: Haiku 4.5, $1 / 1M input, $5 / 1M output.
export class ClaudeHaikuExtractor extends ClaudeExtractor {
  constructor(opts: ApiKeyOptions) {
    super("ClaudeHaikuExtractor", "claude-haiku-4-5", { inputPer1M: 1, outputPer1M: 5 }, opts);
  }
}

// T12, the frontier tier: does Opus's reasoning lift verbatim-text recall
// and bbox accuracy enough to pay ~5x Sonnet? OpenRouter exposes the same
// model as `anthropic/claude-opus-4.7` at the same price. Opus 4.7:
// $5 / 1M input, $25 / 1M output.
export class ClaudeOpusExtractor extends ClaudeExtractor {
  constructor(opts: ApiKeyOptions) {
    super("ClaudeOpusExtractor", "claude-opus-4-7", { inputPer1M: 5, outputPer1M: 25 }, opts);
  }
}
