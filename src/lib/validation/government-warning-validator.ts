import type { ExtractedGovernmentWarning, NetContents } from "../vision/types";
import type { OcrWord } from "../ocr";
import {
  GOVERNMENT_WARNING_BODY,
  PREFIX_BOLD_TARGET,
  PREFIX_FULL,
  SEPARATOR_BETWEEN_PREFIX_AND_BODY,
  BOLD_RATIO_PASS,
  BOLD_RATIO_FAIL,
  type GovernmentWarningCheck,
  type SubscoreResult,
  type SubscoreStatus,
  aggregateStatus,
  minTypeHeightMm,
  isPrefixAllCaps,
  normalizeForTextMatch,
  canonicalStatement,
} from "./government-warning";
import { labelHeightMmFor, toMl } from "../matching/net-contents";
import {
  findPrefixWords,
  findBodyWords,
  measureRelativeBold,
  measureSizeMm,
  type BoldMeasurement,
  type SizeMeasurement,
} from "./bold-size";

/**
 * Optional OCR context. When supplied, the bold + size subscores use
 * Tesseract word bboxes (pixel-tight) instead of the vision model's noisy
 * self-reported `prefix_bbox`. See `bold-size.ts`.
 *
 * Callers that don't have OCR available (e.g. unit tests that exercise the
 * legacy code path) can omit this field; the validator falls back to the
 * model's self-reported flags.
 */
/** The response fields plus the photo reading, which responses omit. */
export interface GovernmentWarningReading extends GovernmentWarningCheck {
  /** The reading before type size and weight were capped at review. */
  photoStatus: SubscoreStatus;
  photoBold: SubscoreStatus;
}

export interface ValidatorOcrContext {
  words: OcrWord[];
  imageBuffer: Buffer;
}

/**
 * The Government Warning validator. Splits R5 into four subscores
 * (text / caps / bold / size) and aggregates with the worst-status rule.
 *
 * Inputs:
 *  - `extracted`: what the vision model reported it saw.
 *  - `declaredNetContents`: needed to pick the §16.22 type-size minimum
 *    (1, 2 or 3 mm).
 *  - `imageDimsPx` and `prefix_bbox`: needed for the pixel→mm size check.
 *    If we can't infer a reliable pixel→mm conversion the size subscore
 *    returns REVIEW (better than a false PASS).
 *  - `ocrContext` (optional): Tesseract word-level OCR. When present, the
 *    bold and size subscores prefer OCR-derived measurements over the
 *    model's self-reported `prefix_bbox` / `prefix_appears_bold`. The
 *    model's flag remains a fallback / corroboration signal.
 *
 * Failure modes the validator is built to catch are enumerated in
 * `docs/government-warning-cases.md`.
 */
export async function validateGovernmentWarning(input: {
  extracted: ExtractedGovernmentWarning;
  declaredNetContents: NetContents;
  imageDimsPx?: { width: number; height: number };
  ocrContext?: ValidatorOcrContext;
  /** True when `declaredNetContents` is a stand-in because nobody gave a size. */
  containerSizeUnknown?: boolean;
}): Promise<GovernmentWarningReading> {
  const { extracted, declaredNetContents, imageDimsPx, ocrContext, containerSizeUnknown } = input;

  // If OCR is supplied, try to locate the prefix and (if possible) body
  // words once and share them between the bold and size subscores.
  let prefixWords: OcrWord[] = [];
  let bodyWords: OcrWord[] = [];
  let boldMeasurement: BoldMeasurement | null = null;
  let sizeMeasurement: SizeMeasurement | null = null;

  if (ocrContext && ocrContext.words.length > 0) {
    prefixWords = findPrefixWords(ocrContext.words);
    if (prefixWords.length > 0) {
      bodyWords = findBodyWords(ocrContext.words, prefixWords);
      if (bodyWords.length > 0) {
        boldMeasurement = await measureRelativeBold(
          ocrContext.imageBuffer,
          prefixWords,
          bodyWords,
        );
      }
      if (imageDimsPx) {
        sizeMeasurement = measureSizeMm(
          prefixWords,
          imageDimsPx,
          declaredNetContents,
        );
      }
    }
  }

  const text = scoreText(extracted.raw_text);
  const caps = scoreCaps(extracted.prefix_text);
  // A bold body breaks §16.22(a)(2) however much bolder the prefix is.
  // It never softens a prefix that already fails.
  const prefixBold = scoreBold(extracted.prefix_appears_bold, boldMeasurement);
  const boldBody =
    extracted.body_appears_bold === true && prefixBold.status !== "fail";
  const bold: SubscoreResult = boldBody
    ? { status: "review", confidence: 0.5 }
    : prefixBold;
  const sizeEstimate = scoreSize(
    extracted.prefix_bbox,
    imageDimsPx,
    declaredNetContents,
    sizeMeasurement,
  );

  // A photo has no physical scale, and the weight comparison only says the
  // prefix is heavier than the body, not that the body is regular. Neither
  // can be confirmed here, so neither may pass.
  const size = atMostReview(sizeEstimate);
  const boldChecked = atMostReview(bold);

  const status = aggregateStatus([text.status, caps.status, boldChecked.status, size.status]);
  const confidence = Math.min(
    text.confidence,
    caps.confidence,
    boldChecked.confidence,
    size.confidence,
  );

  // What the photo reading said before the two caps above.
  const photoStatus = aggregateStatus([text.status, caps.status, bold.status, sizeEstimate.status]);
  const handCheckOnly = text.status === "pass" && caps.status === "pass" && bold.status === "pass";

  // Plain-language reason, one sentence per check that did not pass.
  // This is what Simple mode shows a visitor, so it must not read like
  // a debug string ("caps=fail, bold=review"; design audit 2026-11-13).
  let reason: string | undefined;
  if (handCheckOnly && size.status !== "fail") {
    // With a known size the minimum is in the hand-check checkbox label. An
    // unknown size gets no checkbox, so the reason has to name the minimums.
    reason = containerSizeUnknown
      ? "The wording matches. Type size and bold need a check by hand: at least 1 mm up to 237 mL, 2 mm up to 3 L, 3 mm above 3 L; the container size is not known here (27 CFR §16.22)."
      : "The wording matches. Type size and bold need a check by hand (27 CFR §16.22).";
  } else if (status !== "pass") {
    const lines: string[] = [];
    if (text.status === "fail" && hasLowercaseSurgeonGeneral(extracted.raw_text ?? "")) {
      lines.push('"Surgeon General" must start with capital letters in the warning (27 CFR §16.21).');
    } else if (text.status === "fail") {
      lines.push("The warning text does not match the required federal wording (27 CFR §16.21).");
    } else if (text.status === "review") {
      lines.push("The warning text could not be confirmed against the required wording; a person should check it.");
    }
    if (caps.status === "fail") {
      lines.push('"GOVERNMENT WARNING" must be in capital letters (27 CFR §16.22(a)(2)), and this label does not print it that way.');
    } else if (caps.status === "review") {
      lines.push('It could not be confirmed that "GOVERNMENT WARNING" is in capital letters; a person should check.');
    }
    if (boldBody) {
      lines.push('The text after "GOVERNMENT WARNING" looks bold, and only those two words may be bold (27 CFR §16.22(a)(2)). A person should check.');
    } else if (bold.status === "fail") {
      lines.push('"GOVERNMENT WARNING" must be in bold type (27 CFR §16.22(a)(2)), and on this label it does not look bold.');
    } else if (boldChecked.status === "review") {
      lines.push('This tool cannot confirm from a photo that only "GOVERNMENT WARNING" is in bold type (27 CFR §16.22(a)(2)); a person should check.');
    }
    if (size.status === "fail") {
      lines.push("The warning type is smaller than the minimum size for this container (27 CFR §16.22(b)).");
    } else if (size.status === "review") {
      lines.push("This tool cannot measure type size from a photo; a person should check the minimum size (27 CFR §16.22(b)).");
    }
    reason = lines.join(" ");
  }

  return {
    status,
    confidence,
    subscores: { text, caps, bold: boldChecked, size },
    reason,
    photoStatus,
    photoBold: bold.status,
  };
}

function atMostReview(result: SubscoreResult): SubscoreResult {
  return result.status === "pass" ? { ...result, status: "review" } : result;
}

// ─── text subscore ──────────────────────────────────────────────────────────

function hasLowercaseSurgeonGeneral(raw: string): boolean {
  const match = /\b(surgeon)\s+(general)\b/i.exec(raw.normalize("NFKC").replace(/[\u200B\uFEFF]/g, " "));
  return match !== null && [match[1]!, match[2]!].some((word) => !word.startsWith(word[0]!.toUpperCase()));
}

// Regulator-strict text comparison. We DO NOT relax to REVIEW on
// paraphrase-class differences: from text alone we cannot distinguish
// "model misread compliant label" from "label actually says X" — and
// 27 CFR §16.21 requires the exact regulatory text, so any deviation
// is a FAIL by the rule the reviewer must enforce. The model-misread
// case shows up at a layer above: it pulls the WHOLE verdict to
// REVIEW via the per-field-confidence deferral path (`REVIEW_
// CONFIDENCE_THRESHOLD` in verify.ts), where a human compares the
// printed label to the canonical text directly.
function scoreText(raw: string | null): SubscoreResult {
  if (!raw) {
    // raw_text=null from the extractor is ambiguous — it could mean
    // "no warning visible on the label" OR "the warning is there but
    // the model couldn't read it". The first case is a TTB violation;
    // the second is a low-quality image. We can't distinguish them
    // from the validator alone, so emit confidence=0 (not 1.0) so the
    // orchestrator's image-quality aggregate correctly flags the image
    // as low/bad — letting the reviewer disambiguate. Status stays
    // FAIL so the regulator-strict semantic holds. Per code-review C4.
    return {
      status: "fail",
      confidence: 0,
    };
  }
  // Compare against the canonical full statement after normalization.
  const got = normalizeForTextMatch(raw);
  const want = normalizeForTextMatch(canonicalStatement());

  // The body may be all caps, but "Surgeon General" may not be lowercase.
  if (hasLowercaseSurgeonGeneral(raw)) {
    return { status: "fail", confidence: 1.0 };
  }

  if (got === want) {
    return { status: "pass", confidence: 1.0 };
  }

  // Maybe the extractor returned only the body. Try that.
  const wantBody = normalizeForTextMatch(GOVERNMENT_WARNING_BODY);
  if (got === wantBody) {
    return { status: "pass", confidence: 0.95 };
  }

  // Allow the prefix without colon if everything else is right (regulation
  // requires the colon, so this is a FAIL — but we flag confidence higher
  // because we want the reviewer to see it).
  const wantNoColon = normalizeForTextMatch(
    PREFIX_BOLD_TARGET + SEPARATOR_BETWEEN_PREFIX_AND_BODY + GOVERNMENT_WARNING_BODY,
  );
  if (got === wantNoColon) {
    return {
      status: "fail",
      confidence: 1.0,
    };
  }

  // Look for the prefix prefix at all. If neither prefix variant is present,
  // it's a hard fail; if present, the body diverges — still a fail.
  const hasPrefix = got.includes(normalizeForTextMatch(PREFIX_FULL));
  return {
    status: "fail",
    confidence: hasPrefix ? 1.0 : 0.9,
  };
}

// ─── caps subscore ──────────────────────────────────────────────────────────

function scoreCaps(prefixText: string | null): SubscoreResult {
  // Same as scoreText: null prefix is ambiguous (missing vs unreadable).
  // confidence=0 lets the image-quality aggregate flag it. Per C4.
  if (!prefixText) return { status: "fail", confidence: 0 };
  return isPrefixAllCaps(prefixText)
    ? { status: "pass", confidence: 1.0 }
    : { status: "fail", confidence: 1.0 };
}

// ─── bold subscore ──────────────────────────────────────────────────────────

/**
 * Three signals, in order of authority:
 *   1. OCR-derived mean-stroke-thickness ratio (when confidence is
 *      non-zero) — authoritative, regulator-defensible.
 *   2. Tesseract's per-word `is_bold` flag, when the engine emits it
 *      — corroboration only (treat as advisory, never as the only signal).
 *   3. Vision model's self-reported `prefix_appears_bold` boolean —
 *      fallback when OCR fails to locate the prefix and corroboration
 *      when it doesn't.
 *
 * "prefer_model" mode (implicit): when the OCR stroke metric is in the
 * REVIEW band (1.15 < ratio < 1.5) AND its confidence is low, we defer
 * to the model's report. When both OCR and model agree on FAIL, we
 * return FAIL with high confidence (corroborated finding).
 */
// Exported for unit testing — the wave-14 OCR-fail/model-pass safety
// net is a small but high-stakes code path (bad change here could allow
// non-bold prefixes to skip FAIL). The integration test via the bench
// gives the empirical signal; this pins the unit-level contract.
export function scoreBold(
  appearsBold: boolean | null,
  ocr: BoldMeasurement | null,
): SubscoreResult {
  const ocrStatus = ocr && ocr.confidence > 0 ? ratioToStatus(ocr.ratio) : null;
  const modelStatus =
    appearsBold === true
      ? "pass"
      : appearsBold === false
        ? "fail"
        : ("review" as SubscoreStatus);

  // Tesseract's per-word `is_bold` flag is unreliable on synthetic text
  // (often emits `false` even when the glyph is clearly bold) but on
  // real labels it's a credible third signal. When both prefix and body
  // expose it, we use the DIFFERENCE between fractions as a secondary
  // corroboration.
  const fontBoldStatus: SubscoreStatus | null = (() => {
    if (!ocr) return null;
    const p = ocr.fontBoldFractionPrefix;
    const b = ocr.fontBoldFractionBody;
    if (p === null || b === null) return null;
    // If most prefix words are flagged bold AND most body words are not,
    // that's a strong corroboration of "bold prefix".
    if (p >= 0.5 && b < 0.5) return "pass";
    // If neither side is flagged bold, or both are equally flagged,
    // that's a weak signal — could be a flag that Tesseract just isn't
    // emitting reliably for this build. Don't take it as fail unless the
    // body is MORE bold than the prefix (B2 inverse case).
    if (b > p + 0.3) return "fail";
    return null;
  })();

  if (ocrStatus !== null) {
    // OCR stroke metric is the primary authority. Fold in the font-bold
    // and model signals as corroboration.
    const signals: SubscoreStatus[] = [ocrStatus];
    if (fontBoldStatus !== null) signals.push(fontBoldStatus);
    if (modelStatus !== "review") signals.push(modelStatus);

    // Count agreement: how many signals match the OCR verdict?
    const agreeing = signals.filter((s) => s === ocrStatus).length;
    const corroborated = agreeing >= 2 && signals.length >= 2;

    // OCR pass: if model OR font-bold contradicts with "fail", and OCR
    // ratio is in the lower half of the pass band, drop to REVIEW.
    if (ocrStatus === "pass") {
      const ratio = ocr!.ratio;
      const inLowerPassBand = ratio < BOLD_RATIO_PASS + 0.2;
      const contradicted =
        (modelStatus === "fail" || fontBoldStatus === "fail") &&
        inLowerPassBand;
      if (contradicted) {
        return { status: "review", confidence: Math.max(0.4, ocr!.confidence - 0.2) };
      }
      return {
        status: "pass",
        confidence: corroborated
          ? Math.min(0.95, ocr!.confidence + 0.15)
          : ocr!.confidence,
      };
    }

    // OCR fail: drop to REVIEW when the vision model strongly
    // disagrees — even without explicit font-bold corroboration.
    //
    // Wave-14 / Hypothesis A: the original AND-of-three requirement
    // (model-pass AND fontBold-pass) effectively never fired in
    // production because `fontBoldStatus` is `null` (not "pass") on
    // every Tesseract build we ship — the LSTM engine doesn't
    // populate `is_bold` reliably. As a result, a high-confidence
    // OCR FAIL on a label the vision model called bold went straight
    // through to verdict=FAIL, even though the safety-net comment
    // explicitly says "suspicious — drop to REVIEW so a human
    // looks." Per wave-13 bench analysis, 20 deterministic
    // false-fails on visibly-compliant labels (oracle-confirmed)
    // were stuck in this exact code path.
    //
    // The baseline repeatability study in docs/EXPERIMENTS.md proposed this:
    //  - false-fail count drops by >= 5 (operator-cost win).
    //  - false-pass-on-correct count must NOT increase (regulator-
    //    dangerous regression check).
    //  - failOrReviewRateOnWrong stays >= 99.4% (within 2 sigma of
    //    100% baseline).
    if (ocrStatus === "fail") {
      const modelDisagrees = modelStatus === "pass";
      const fontBoldContradicts = fontBoldStatus === "fail";
      // Route to REVIEW when the vision model says "pass" AND the
      // font-bold signal does NOT actively contradict (i.e. it's
      // either null/unknown or also "pass"). We keep the FAIL only
      // when fontBold positively corroborates the OCR fail.
      if (modelDisagrees && !fontBoldContradicts) {
        return { status: "review", confidence: 0.4 };
      }
      // Corroborated fail = high-confidence FAIL.
      return {
        status: "fail",
        confidence: corroborated
          ? Math.min(0.95, ocr!.confidence + 0.15)
          : ocr!.confidence,
      };
    }

    // OCR review: defer to model when it's confident, otherwise stay review.
    if (modelStatus !== "review") {
      // prefer_model in the ambiguous OCR band.
      return { status: modelStatus, confidence: 0.55 };
    }
    return { status: "review", confidence: ocr!.confidence };
  }

  // No OCR signal — fall back to the model + font-bold (if available).
  if (fontBoldStatus !== null && modelStatus === fontBoldStatus) {
    // The font-bold signal alone, but corroborated by the model.
    // `fontBoldStatus` is only ever "pass" | "fail" (never "review")
    // per its construction above, so this is a 2-signal agreement.
    return { status: fontBoldStatus, confidence: 0.7 };
  }
  if (appearsBold === true) return { status: "pass", confidence: 0.6 };
  if (appearsBold === false) return { status: "fail", confidence: 0.6 };
  return { status: "review", confidence: 0.5 };
}

function ratioToStatus(ratio: number): SubscoreStatus {
  if (ratio >= BOLD_RATIO_PASS) return "pass";
  if (ratio < BOLD_RATIO_FAIL) return "fail";
  return "review";
}

// ─── size subscore ──────────────────────────────────────────────────────────

function scoreSize(
  bbox: ExtractedGovernmentWarning["prefix_bbox"],
  imageDimsPx: { width: number; height: number } | undefined,
  declaredNetContents: NetContents,
  ocrSize: SizeMeasurement | null,
): SubscoreResult {
  // Prefer OCR-derived prefix size when available — Tesseract word bboxes
  // are pixel-tight while the model's `prefix_bbox` is heuristic.
  if (ocrSize && imageDimsPx) {
    return sizeFromMm(ocrSize.prefixMm, ocrSize.minMm, 0.6);
  }

  if (!bbox || !imageDimsPx) {
    // No bbox, no image dims — we cannot estimate type size. REVIEW.
    return { status: "review", confidence: 0.4 };
  }
  // Pixel-to-mm conversion is approximate: we assume the long edge of the
  // image is roughly the height of the bottle's label, which for a typical
  // 750ml bottle is ~100mm. This is a v1 heuristic — Phase 3 refines it
  // by inferring label face from class + net-contents. The bbox reported
  // by a vision model is also approximate (it may be tighter than the
  // actual glyph bounds), so we use generous bands rather than strict
  // thresholds and prefer REVIEW over FAIL for borderline cases.
  const longEdgePx = Math.max(imageDimsPx.width, imageDimsPx.height);
  const assumedLabelHeightMm = labelHeightMmFor(declaredNetContents);
  const pxPerMm = longEdgePx / assumedLabelHeightMm;
  const prefixMm = bbox.height / pxPerMm;
  const minMm = minTypeHeightMm(toMl(declaredNetContents));
  return sizeFromMm(prefixMm, minMm, 0.4);
}

/**
 * Apply the size threshold bands. ADVISORY — the size subscore is the
 * weakest evidence on this validator: the pixel-to-mm conversion
 * assumes the long edge of the image equals the label face height for
 * the declared net contents, which has no aspect-ratio correction (a
 * cropped photo and a full-bottle photo of the same label can read out
 * very different `prefixMm`).
 *
 * Bands:
 *   - ≥ minMm * 0.8 → pass
 *   - else            review (never FAIL — see above)
 *
 * The 0.8 allows for the error of the estimate. A wider band passed type
 * that was well under the minimum, so it was removed.
 */
// Exported for unit testing.
//
export function sizeFromMm(
  prefixMm: number,
  minMm: number,
  confidence: number,
): SubscoreResult {
  if (prefixMm >= minMm * 0.8) {
    return { status: "pass", confidence };
  }
  return { status: "review", confidence: Math.min(confidence, 0.5) };
}

// labelHeightMmFor lives in src/lib/matching/net-contents.ts (single source).
