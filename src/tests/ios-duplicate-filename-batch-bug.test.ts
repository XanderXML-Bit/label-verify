import { describe, expect, it, vi } from "vitest";
import type { VerifyResponse } from "@/lib/types";

// Mock verifyLabel so we can count how many times the orchestrator
// actually fired (i.e. how many images the server thought it had).
const verifyLabelMock = vi.fn();
vi.mock("@/lib/verify", () => ({
  verifyLabel: (...args: unknown[]) => verifyLabelMock(...args),
}));

import { POST } from "@/app/api/verify/batch/route";

const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff]);

function fakeResult(): VerifyResponse {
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

function iphoneJpeg(displayName: string, sizePadding: number): File {
  // Pad the buffer so each File has a different `.size` — the
  // CLIENT-side dedup uses (name, size, lastModified) and the iPhone
  // multi-pick stages all five distinct files. Server-side, only
  // `.name` is consulted; that's the collision we're proving.
  const buf = Buffer.concat([TINY_JPEG, Buffer.alloc(sizePadding, 0x20)]);
  const blob = new Blob([buf as unknown as BlobPart], { type: "image/jpeg" });
  return new File([blob], displayName, {
    type: "image/jpeg",
    lastModified: 1_700_000_000_000 + sizePadding,
  });
}

let ipCounter = 11_000;
function freshIp(): string {
  ipCounter++;
  return `198.18.${(ipCounter >> 8) & 0xff}.${ipCounter & 0xff}`;
}

function makeReq(form: FormData): Request {
  return new Request("http://test.local/api/verify/batch", {
    method: "POST",
    body: form,
    headers: {
      "content-length": "1000",
      "x-forwarded-for": freshIp(),
    },
  });
}

const DECLARED_BASE = {
  brand_name: "Stone's Throw",
  class_type: "Pale Ale",
  class_category: "beer" as const,
  abv_percent: 6.4,
  net_contents: "12 fl_oz",
  producer: "Stone's Throw Brewing Co.",
  country_of_origin: "USA",
};

describe("/api/verify/batch with repeated image names", () => {
  it.each(["pasted JSON", "attached CSV"])(
    "rejects a %s manifest without guessing from picker order",
    async (format) => {
      verifyLabelMock.mockReset();
      verifyLabelMock.mockResolvedValue(fakeResult());
      const form = new FormData();
      for (let index = 1; index <= 5; index++) {
        form.append("image", iphoneJpeg("image.jpg", index * 100));
      }
      if (format === "pasted JSON") {
        form.append(
          "manifest",
          JSON.stringify(
            Array.from({ length: 5 }, () => ({
              filename: "image.jpg",
              ...DECLARED_BASE,
            })),
          ),
        );
      } else {
        const csv =
          "filename,brand_name,class_type,class_category,abv_percent,net_contents,producer,country_of_origin\n" +
          `image.jpg,${DECLARED_BASE.brand_name},Pale Ale,beer,6.4,12 fl_oz,Synthetic Fixture,USA\n`.repeat(
            5,
          );
        form.append(
          "application",
          new File([csv], "roster.csv", { type: "text/csv" }),
        );
      }
      const response = await POST(makeReq(form));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: expect.stringMatching(/^Uploaded images share/),
      });
      expect(verifyLabelMock).not.toHaveBeenCalled();
    },
  );

  it("AUTO-PAIR + BROADCAST: 5 iPhone files (all 'image.jpg') + 1 single-product JSON should pair all 5 via broadcast", async () => {
    verifyLabelMock.mockReset();
    verifyLabelMock.mockResolvedValue(fakeResult());
    const prev = process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try {
      const fd = new FormData();
      fd.append("image", iphoneJpeg("image.jpg", 100));
      fd.append("image", iphoneJpeg("image.jpg", 200));
      fd.append("image", iphoneJpeg("image.jpg", 300));
      fd.append("image", iphoneJpeg("image.jpg", 400));
      fd.append("image", iphoneJpeg("image.jpg", 500));
      const json = JSON.stringify({
        brand_name: "Stone's Throw",
        class_type: "Pale Ale",
        class_category: "beer",
        abv_percent: 6.4,
        net_contents: "12 fl_oz",
        producer: "Stone's Throw Brewing Co.",
        country_of_origin: "USA",
      });
      const blob = new Blob([json], { type: "application/json" });
      fd.append(
        "application",
        new File([blob], "declared.json", { type: "application/json" }),
      );
      const resp = await POST(makeReq(fd));
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as {
        count: number;
        pairing: { mode: string; broadcast?: boolean };
      };
      // Broadcast should fan the 1 JSON across all 5 photos.
      expect(body.count).toBe(5);
      expect(body.pairing.mode).toBe("auto-broadcast");
      expect(body.pairing.broadcast).toBe(true);
    } finally {
      if (prev !== undefined) process.env.GOOGLE_API_KEY = prev;
    }
  });
});
