import type { FieldComparison } from "./index";

/**
 * ABV comparator. Class-aware percentage-point tolerance per
 * TEST-STRATEGY.md §7:
 *   beer:             ±0.3 pp absolute
 *   wine < 14% ABV:   ±0.5 pp absolute
 *   wine ≥ 14% ABV:   ±1.0 pp absolute
 *   distilled spirits ±0.15 pp absolute
 *   fortified wine:   ±1.0 pp absolute
 *
 * "Percentage points," not "percent" — i.e. an additive band, not
 * relative. 6.4 ± 0.3 is [6.1, 6.7], not 6.4 × (1 ± 0.003).
 */

export type ClassCategory =
  | "beer"
  | "wine"
  | "distilled_spirits"
  | "fortified_wine";

export function abvTolerancePP(cls: ClassCategory, abv: number): number {
  switch (cls) {
    case "beer":
      return 0.3;
    case "wine":
      return abv < 14 ? 0.5 : 1.0;
    case "distilled_spirits":
      return 0.15;
    case "fortified_wine":
      return 1.0;
  }
}

/**
 * The wordings 27 CFR §5.65(b) allows for distilled spirits: "alcohol N
 * percent by volume", "N percent alcohol by volume" or "alcohol by volume N
 * percent", with "alc", "%", "/" and "vol" as the only short forms.
 */
function isAllowedSpiritsStatement(statement: string): boolean {
  const s = statement
    .toLowerCase()
    .replace(/[()[\]:,“”"]|\.(?!\d)|(?<!\d)\./g, " ")
    .replace(/\balcohol\b/g, "alc")
    .replace(/\bvolume\b/g, "vol")
    .replace(/\bpercent\b/g, "%")
    .replace(/\bby\b/g, "/")
    .replace(/\s+/g, " ");
  // \b after "vol" keeps a longer word such as "volumetric" out.
  return /alc ?\/? ?\d+(\.\d+)? ?% ?\/ ?vol\b|\d+(\.\d+)? ?% ?alc ?\/ ?vol\b|alc ?\/ ?vol ?\d+(\.\d+)? ?%/.test(s);
}

/**
 * The number can match while the wording is not allowed. Only distilled
 * spirits are checked, and the check can lower a result but never raise it.
 */
export function checkSpiritsStatement(
  result: FieldComparison,
  cls: ClassCategory,
  statement: string | null,
): FieldComparison {
  if (cls !== "distilled_spirits" || result.status === "fail") return result;
  // "ABV" is checked first: an allowed wording beside it does not excuse it.
  const usesAbv = statement !== null && /\ba\.?\s*b\.?\s*v\b/i.test(statement);
  if (!usesAbv && statement && isAllowedSpiritsStatement(statement)) return result;
  const { passReason: _passReason, ...rest } = result;
  void _passReason;
  if (usesAbv) {
    return {
      ...rest,
      status: "fail",
      reason: `The label says "${statement}". "ABV" is not an allowed abbreviation for distilled spirits (27 CFR §5.65(b)). Use a form such as "40% alc/vol".`,
    };
  }
  return {
    ...rest,
    status: "review",
    reason: statement
      ? `Check the wording "${statement}" against the allowed forms, such as "40% alc/vol" (27 CFR §5.65(b)).`
      : "The wording of the alcohol statement was not read, so it could not be checked (27 CFR §5.65(b)).",
  };
}

export function compareAbv(
  declared: number,
  cls: ClassCategory,
  extracted: number | null,
  extractedConfidence: number,
): FieldComparison {
  if (extracted === null || Number.isNaN(extracted)) {
    return {
      field: "abv_percent",
      status: "fail",
      expected: declared,
      actual: null,
      confidence: 0,
      reason: "No ABV value found on the label.",
    };
  }
  const tol = abvTolerancePP(cls, declared);
  const delta = Math.abs(declared - extracted);
  const pass = delta <= tol;
  // Even a passing match returns REVIEW if the extractor confidence is low.
  // Floor bumped from 0.60 → 0.70 to align with the intelligence-first
  // deferral policy: when the extractor isn't confident, prefer a human.
  const review = pass && extractedConfidence < 0.7;
  // Wave-35 Track 1 #1: emit `passReason` on the tolerance-applied
  // bin so a reviewer auditing a PASS understands WHY it wasn't FAIL.
  // Trivial exact-match PASSes (delta === 0) get no passReason —
  // there's nothing interesting to say. Threshold is `delta > 0`
  // (any non-zero delta within tolerance is interesting).
  const passReason: string | undefined =
    pass && !review && delta > 0
      ? `Tolerance applied: declared ${declared}%, label printed ${extracted}% — within the ±${tol} pp ${cls.replace("_", " ")} allowance.`
      : undefined;
  return {
    field: "abv_percent",
    status: review ? "review" : pass ? "pass" : "fail",
    expected: declared,
    actual: extracted,
    confidence: extractedConfidence,
    reason: pass
      ? review
        ? `ABV matches within ±${tol} pp but extractor confidence is low (${extractedConfidence.toFixed(2)}).`
        : undefined
      : `Declared ${declared}% vs printed ${extracted}% — off by ${delta.toFixed(2)} pp (allowed ±${tol} pp for ${cls}).`,
    ...(passReason ? { passReason } : {}),
  };
}
