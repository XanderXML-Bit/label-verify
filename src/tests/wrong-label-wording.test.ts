import { describe, expect, it } from "vitest";
import { checkSpiritsStatement, compareAbv } from "@/lib/matching/abv";
import {
  minTypeHeightMm,
  GOVERNMENT_WARNING_BODY,
  PREFIX_FULL,
} from "@/lib/validation/government-warning";
import {
  sizeFromMm,
  validateGovernmentWarning,
} from "@/lib/validation/government-warning-validator";

const spirits = (statement: string | null) =>
  checkSpiritsStatement(
    compareAbv(40, "distilled_spirits", 40, 0.95),
    "distilled_spirits",
    statement,
  );

describe("distilled spirits alcohol wording (27 CFR 5.65(b))", () => {
  it.each([
    "40% alc/vol",
    "40.0% ALC/VOL",
    "Alc. 40 percent by vol.",
    "Alc 40% by vol",
    "40% Alcohol by Volume",
    "Alcohol by Volume: 40%",
    "40% Alc./Vol. (80 Proof)",
    "Bottled at 40 percent alcohol by volume",
    "ALC.40% BY VOL.",
    "Alc./Vol.40%",
  ])("passes %s", (statement) => {
    expect(spirits(statement).status).toBe("pass");
  });

  it.each([
    "40% ABV",
    "40% A.B.V.",
    "40% alc/vol ABV",
    "40% Alc./Vol. (40% ABV)",
    "40% alc/vol (40% A. B. V.)",
  ])("fails %s and says why", (statement) => {
    const result = spirits(statement);
    expect(result.status).toBe("fail");
    expect(result.reason).toContain("ABV");
  });

  it.each([null, "80 Proof", "40% vol", "40% alc/volumetric"])("sends %s to review", (statement) => {
    expect(spirits(statement).status).toBe("review");
  });

  it("leaves beer alone", () => {
    const beer = compareAbv(5, "beer", 5, 0.95);
    expect(checkSpiritsStatement(beer, "beer", "5% ABV")).toBe(beer);
  });
});

describe("Surgeon General capitals (27 CFR 16.21)", () => {
  const check = (body: string) =>
    validateGovernmentWarning({
      extracted: {
        raw_text: `${PREFIX_FULL} ${body}`,
        prefix_text: PREFIX_FULL,
        prefix_bbox: null,
        prefix_appears_bold: true,
        prefix_appears_caps: true,
      },
      declaredNetContents: { value: 750, unit: "ml" },
    });

  it.each(["surgeon general", "Surgeon general", "surgeon General", "surgeon\u200Bgeneral"])(
    "fails %s",
    async (words) => {
      const gov = await check(GOVERNMENT_WARNING_BODY.replace("Surgeon General", words));
      expect(gov.subscores.text.status).toBe("fail");
      expect(gov.reason).toContain("Surgeon General");
    },
  );

  it.each([GOVERNMENT_WARNING_BODY, GOVERNMENT_WARNING_BODY.toUpperCase()])(
    "accepts the required capitals",
    async (body) => {
      expect((await check(body)).subscores.text.status).toBe("pass");
    },
  );
});

describe("type weight and size", () => {
  it("does not pass a bold warning body", async () => {
    const gov = await validateGovernmentWarning({
      extracted: {
        raw_text: `${PREFIX_FULL} ${GOVERNMENT_WARNING_BODY}`,
        prefix_text: PREFIX_FULL,
        prefix_bbox: null,
        prefix_appears_bold: true,
        prefix_appears_caps: true,
        body_appears_bold: true,
      },
      declaredNetContents: { value: 750, unit: "ml" },
    });
    expect(gov.subscores.bold.status).toBe("review");
    expect(gov.reason).toContain("looks bold");
  });

  it("keeps a failing prefix failed when the body is bold too", async () => {
    const gov = await validateGovernmentWarning({
      extracted: {
        raw_text: `${PREFIX_FULL} ${GOVERNMENT_WARNING_BODY}`,
        prefix_text: PREFIX_FULL,
        prefix_bbox: null,
        prefix_appears_bold: false,
        prefix_appears_caps: true,
        body_appears_bold: true,
      },
      declaredNetContents: { value: 750, unit: "ml" },
    });
    expect(gov.subscores.bold.status).toBe("fail");
  });

  it("asks for 3 mm above 3 L", () => {
    expect([237, 750, 3000, 4000].map(minTypeHeightMm)).toEqual([1, 2, 2, 3]);
  });

  it("does not pass an estimate well under the minimum", () => {
    expect(sizeFromMm(1.5, 2, 0.6).status).toBe("review");
    expect(sizeFromMm(1.6, 2, 0.6).status).toBe("pass");
  });
});
