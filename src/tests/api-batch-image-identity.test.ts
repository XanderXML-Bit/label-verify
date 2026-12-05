// Batch route regressions for image identity, manifest overrides, and
// skipped-image reporting (PR #124 review findings).
//
// The verifier is mocked. Each image carries distinct bytes, so the test can
// tell which upload reached the verifier with which declaration.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerifyResponse } from "@/lib/types";
import type { PairingSummary } from "@/lib/batch-pairing";

const verifyLabelMock = vi.fn();
vi.mock("@/lib/verify", () => ({
  verifyLabel: (...args: unknown[]) => verifyLabelMock(...args),
}));

import { POST } from "@/app/api/verify/batch/route";

function declared(brand_name: string) {
  return {
    brand_name,
    class_type: "Pilsner",
    class_category: "beer",
    abv_percent: 5,
    net_contents: "12 fl_oz",
    producer: "Fixture Brewery",
    country_of_origin: "USA",
  };
}

// The first byte marks the image. The route never decodes pixels here.
function image(name: string, marker: number, type = "image/png"): File {
  return new File([new Uint8Array([marker, 0x50, 0x4e, 0x47])], name, { type });
}

function json(name: string, value: unknown): File {
  return new File([JSON.stringify(value)], name, { type: "application/json" });
}

function csv(name: string, rows: Array<Record<string, string | number>>): File {
  const keys = Object.keys(rows[0]!);
  const body = [keys.join(","), ...rows.map((r) => keys.map((k) => String(r[k])).join(","))].join("\n");
  return new File([body], name, { type: "text/csv" });
}

let ip = 0;
async function post(files: File[], manifest = "") {
  const form = new FormData();
  form.append("manifest", manifest);
  for (const f of files) form.append(f.name, f);
  ip += 1;
  const response = await POST(
    new Request("http://test.local/api/verify/batch", {
      method: "POST",
      body: form,
      headers: { "content-length": "1000", "x-forwarded-for": `198.19.7.${ip}` },
    }),
  );
  const body = (await response.json()) as {
    error?: string;
    count?: number;
    pairing?: PairingSummary;
    results?: Array<{ filename: string; upload?: number; status: string }>;
  };
  return { status: response.status, body };
}

// Verifier calls as (image marker, declared brand) pairs, in call order.
function calls(): Array<[number, string]> {
  return verifyLabelMock.mock.calls.map(([bytes, d]) => [
    (bytes as Buffer)[0]!,
    (d as { brand_name: string }).brand_name,
  ]);
}

function passResult(): VerifyResponse {
  return {
    verdict: "pass",
    imageQuality: "good",
    fields: {} as VerifyResponse["fields"],
    governmentWarning: {} as VerifyResponse["governmentWarning"],
    extracted: {} as VerifyResponse["extracted"],
    timings: { preprocess: 1, ocr: null, vision: 1, matching: 1, total: 3 },
    modelId: "mock",
    modelVersion: "mock-v1",
    modeUsed: "default",
    requiresHumanReview: false,
    reviewReasons: [],
  };
}

beforeEach(() => {
  vi.stubEnv("GOOGLE_API_KEY", undefined);
  verifyLabelMock.mockReset();
  verifyLabelMock.mockResolvedValue(passResult());
});
afterEach(() => vi.unstubAllEnvs());

describe("batch image identity", () => {
  it("gives two same-name uploads their own upload positions", async () => {
    const red = image("bottle.png", 1);
    const blue = image("bottle.png", 2);
    const { status, body } = await post([red, json("bottle.json", declared("Iris")), blue]);
    expect(status).toBe(200);
    expect(body.results?.map((r) => [r.filename, r.upload])).toEqual([
      ["bottle.png", 0],
      ["bottle.png", 2],
    ]);
    expect(calls()).toEqual([
      [1, "Iris"],
      [2, "Iris"],
    ]);
  });

  it("reports the uploaded position for manifest rows that use another extension", async () => {
    const fern = image("fern-front.png", 3);
    const rows = [{ filename: "FERN-FRONT.webp", ...declared("Fern") }];
    const { status, body } = await post([json("notes.json", declared("Other")), fern], JSON.stringify(rows));
    expect(status).toBe(200);
    expect(body.results?.map((r) => [r.filename, r.upload])).toEqual([["FERN-FRONT.webp", 1]]);
  });
});

describe("pasted manifest override with application documents staged", () => {
  const fern = image("fern-front.png", 3);
  const ochre = image("ochre.png", 4);
  const rows = [
    { filename: "fern-front.png", ...declared("Fern") },
    { filename: "ochre.png", ...declared("Ochre") },
  ];

  it("ignores matching application documents when it indexes images", async () => {
    const files = [fern, ochre, json("fern-front.json", declared("Fern")), json("ochre.json", declared("Ochre"))];
    const { status, body } = await post(files, JSON.stringify(rows));
    expect(status).toBe(200);
    expect(calls()).toEqual([
      [3, "Fern"],
      [4, "Ochre"],
    ]);
    expect(body.pairing?.submittedImages).toBe(2);
    expect(body.pairing?.skippedImages).toEqual([]);
  });

  it.each(["lot-42.csv", "roster.csv"])("pairs lot-420 and lot-42 beside %s", async (document) => {
    const lot420 = image("lot-420.png", 5);
    const lot42 = image("lot-42.png", 6);
    const manifest = [
      { filename: "lot-420.png", ...declared("Lot Four Twenty") },
      { filename: "lot-42.png", ...declared("Lot Forty Two") },
    ];
    const staged = csv(document, [{ filename: "lot-42.png", ...declared("Staged") }]);
    const { status } = await post([lot420, lot42, staged], JSON.stringify(manifest));
    expect(status).toBe(200);
    expect(calls()).toEqual([
      [5, "Lot Four Twenty"],
      [6, "Lot Forty Two"],
    ]);
  });

  it("still rejects two images with one stem before verification", async () => {
    const twin = image("FERN-FRONT.jpg", 7, "image/jpeg");
    const { status, body } = await post([fern, twin, json("fern-front.json", declared("Fern"))], JSON.stringify(rows));
    expect(status).toBe(400);
    expect(body.error).toMatch(/Uploaded images share the filename stem "fern-front"/);
    expect(verifyLabelMock).not.toHaveBeenCalled();
  });

  it("still rejects two manifest rows with one stem before verification", async () => {
    const repeated = [rows[0], { ...rows[1], filename: "FERN-FRONT.jpg" }];
    const { status, body } = await post([fern, ochre], JSON.stringify(repeated));
    expect(status).toBe(400);
    expect(body.error).toMatch(/Manifest rows share the filename stem "fern-front"/);
    expect(verifyLabelMock).not.toHaveBeenCalled();
  });

  it("names an uploaded image that no manifest row names", async () => {
    const { status, body } = await post([fern, ochre], JSON.stringify([rows[0]]));
    expect(status).toBe(200);
    expect(body.pairing?.submittedImages).toBe(2);
    expect(body.pairing?.skippedImages).toEqual([{ image: "ochre.png", upload: 1, reason: "unmatched" }]);
  });
});

describe("skipped-image reporting without a manifest", () => {
  const apps = [json("fern-front.json", declared("Fern")), json("fern-app.json", declared("Other"))];

  it("names the ambiguous image and keeps it out of verification", async () => {
    const files = [
      image("fern-back.png", 8),
      ...apps,
      json("ochre.json", declared("Ochre")),
      image("ochre.png", 4),
      image("fern-front.png", 3),
    ];
    const { status, body } = await post(files);
    expect(status).toBe(200);
    expect(calls().sort()).toEqual([
      [3, "Fern"],
      [4, "Ochre"],
    ]);
    expect(body.pairing?.submittedImages).toBe(3);
    expect(body.pairing?.skippedImages).toEqual([
      { image: "fern-back.png", upload: 0, reason: "ambiguous", applications: ["fern-front.json", "fern-app.json"] },
    ]);
  });

  it("names every conflict when no image pairs", async () => {
    const { status, body } = await post([image("fern-back.png", 8), image("fern-side.png", 9), ...apps]);
    expect(status).toBe(400);
    expect(body.error).toContain("fern-back.png matches fern-front.json, fern-app.json");
    expect(body.error).toContain("fern-side.png matches fern-front.json, fern-app.json");
    expect(verifyLabelMock).not.toHaveBeenCalled();
  });
});

describe("matched images rejected before verification", () => {
  it.each(["pasted", "automatic"] as const)("reports distinct outcomes and accepts a corrected %s declaration", async (mode) => {
    const pasted = mode === "pasted";
    const submit = (brand: string) => post([
      json("ochre.json", declared("Ochre")),
      image("clay.png", 10),
      image("stray.png", 11),
      image("ochre.png", 4),
      ...(pasted ? [] : [
        json("clay.json", declared(brand)),
        json("fern-front.json", declared("Fern")),
        image("fern-back.png", 8),
        json("fern-app.json", declared("Other")),
      ]),
    ], pasted ? JSON.stringify([
      { filename: "ochre.png", ...declared("Ochre") },
      { filename: "CLAY.webp", ...declared(brand) },
    ]) : "");
    const otherSkips = [
      { image: "stray.png", upload: 2, reason: "unmatched" },
      ...(pasted ? [] : [{
        image: "fern-back.png", upload: 6, reason: "ambiguous", applications: ["fern-front.json", "fern-app.json"],
      }]),
    ];
    const submitted = pasted ? 3 : 4;
    const first = await submit("");
    expect(first.status).toBe(200);
    expect(first.body.count).toBe(1);
    expect(first.body.pairing?.submittedImages).toBe(submitted);
    expect(first.body.results?.map((row) => row.upload)).toEqual([3]);
    expect(calls()).toEqual([[4, "Ochre"]]);
    expect(first.body.pairing?.skippedImages).toEqual([
      {
        image: "clay.png", upload: 1, reason: "matched-invalid",
        detail: expect.stringMatching(pasted ? /CLAY\.webp.*declared fields invalid.*brand/i : /clay\.json.*brand_name/i),
      },
      ...otherSkips,
    ]);

    verifyLabelMock.mockClear();
    const retry = await submit("Clay");
    expect(retry.status).toBe(200);
    expect(retry.body.count).toBe(2);
    expect(retry.body.pairing?.submittedImages).toBe(submitted);
    expect(retry.body.results?.map((row) => row.upload).sort()).toEqual([1, 3]);
    expect(retry.body.pairing?.skippedImages).toEqual(otherSkips);
    expect(calls().sort((a, b) => a[0] - b[0])).toEqual([[4, "Ochre"], [10, "Clay"]]);
  });
});
