import { describe, expect, it, vi, beforeEach } from "vitest";
import type { DeclaredFields, VerifyResponse } from "@/lib/types";

const verifyLabelMock = vi.fn();
vi.mock("@/lib/verify", () => ({
  verifyLabel: (...args: unknown[]) => verifyLabelMock(...args),
}));

import { GET } from "@/app/api/verify/batch/[id]/stream/route";
import {
  claimBatchProcessing,
  createBatch,
  getBatch,
  releaseBatchProcessing,
  setItemError,
  setItemResult,
  type BatchItem,
} from "@/lib/batch-store";

const DECLARED: DeclaredFields = {
  brand_name: "Stone's Throw",
  class_type: "Pale Ale",
  class_category: "beer",
  abv_percent: 6.4,
  net_contents: { value: 12, unit: "fl_oz" },
  producer: "Stone's Throw Brewing Co.",
  country_of_origin: "USA",
};

function fakeResult(verdict: "pass" | "fail" | "review" = "pass"): VerifyResponse {
  return {
    verdict,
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

function makeItem(index: number, filename: string): Omit<BatchItem, "status"> {
  return {
    index,
    filename,
    imageBytes: Buffer.from([0xff, 0xd8, 0xff]),
    mime: "image/jpeg",
    declared: DECLARED,
  };
}

function ctx(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

async function streamText(resp: Response): Promise<string> {
  return await resp.text();
}

describe("/api/verify/batch/[id]/stream", () => {
  beforeEach(() => {
    verifyLabelMock.mockReset();
    verifyLabelMock.mockResolvedValue(fakeResult("pass"));
  });

  it("sends each fresh terminal row's upload position and omits it for an older record", async () => {
    const job = createBatch([
      { ...makeItem(0, "seal.png"), upload: 3 },
      makeItem(1, "legacy.png"),
      { ...makeItem(2, "rill.png"), upload: 0, imageBytes: Buffer.from([0x01]) },
    ]);
    verifyLabelMock.mockImplementation(async (bytes: Buffer) => {
      if (bytes[0] === 0x01) throw new Error("fixture error");
      return fakeResult("pass");
    });

    const resp = await GET(new Request("http://test.local/stream"), ctx(job.id));
    const items = (await streamText(resp))
      .trimEnd()
      .split("\n\n")
      .filter((frame) => frame.startsWith("event: item"))
      .map((frame) => JSON.parse(frame.split("\n")[1]!.slice("data: ".length)) as Record<string, unknown>);

    const byIndex = new Map(items.map((item) => [item.index, item]));
    expect(byIndex.get(0)).toMatchObject({ filename: "seal.png", upload: 3, status: "done" });
    // Upload 0 is a real position, not a missing value.
    expect(byIndex.get(2)).toMatchObject({ filename: "rill.png", upload: 0, status: "error", error: "fixture error" });
    // No guessed position for a record written without one.
    expect(byIndex.get(1)).toMatchObject({ filename: "legacy.png", status: "done" });
    expect(byIndex.get(1)).not.toHaveProperty("upload");
  });

  it("rejects a second processor while a batch is already locked", async () => {
    const job = createBatch([makeItem(0, "a.jpg")]);
    expect(claimBatchProcessing(job)).toBe(true);
    try {
      const resp = await GET(new Request("http://test.local/stream"), ctx(job.id));
      expect(resp.status).toBe(409);
      expect(await resp.text()).toMatch(/already processing/i);
      expect(verifyLabelMock).not.toHaveBeenCalled();
    } finally {
      releaseBatchProcessing(job);
    }
  });

  it("replays stored terminal items before done and verifies only pending work", async () => {
    const pending = makeItem(1, "pending.jpg");
    const job = createBatch([makeItem(0, "done.jpg"), pending, makeItem(2, "error.jpg")]);
    const storedResult = fakeResult("review");
    const storedError = "Original verifier error";
    setItemResult(job, 0, storedResult);
    setItemError(job, 2, storedError);

    const resp = await GET(new Request("http://test.local/stream"), ctx(job.id));
    expect(resp.status).toBe(200);
    const frames = (await streamText(resp)).trimEnd().split("\n\n");

    expect(verifyLabelMock.mock.calls).toEqual([
      [pending.imageBytes, DECLARED, { abortSignal: expect.any(AbortSignal) }],
    ]);
    expect(frames[0]).toBe('event: start\ndata: {"count":3}');
    expect(frames.at(-1)).toBe('event: done\ndata: {"passed":1,"failed":0,"review":1,"errored":1}');
    const items = frames.slice(1, -1).map((frame) => {
      const [event, data] = frame.split("\n");
      expect(event).toBe("event: item");
      return JSON.parse(data!.slice("data: ".length));
    });
    expect(items).toHaveLength(3);
    expect(items).toEqual(expect.arrayContaining([
      { index: 0, filename: "done.jpg", status: "done", result: storedResult },
      { index: 1, filename: "pending.jpg", status: "done", result: fakeResult("pass") },
      { index: 2, filename: "error.jpg", status: "error", error: storedError },
    ]));
    expect(job.doneCount).toBe(3);
  });

  it("replays each stored row with exactly the fields the live row had", async () => {
    // Index 0 passes review, index 1 errors, index 2 is an older record
    // without an upload position. Upload 0 checks that zero is kept.
    const items = (): Omit<BatchItem, "status">[] => [
      { ...makeItem(0, "seal.png"), upload: 4 },
      { ...makeItem(1, "rill.png"), upload: 0, imageBytes: Buffer.from([0x01]) },
      makeItem(2, "legacy.png"),
    ];
    verifyLabelMock.mockImplementation(async (bytes: Buffer) => {
      if (bytes[0] === 0x01) throw new Error("fixture error");
      return fakeResult("review");
    });
    const itemData = async (jobId: string) =>
      (await streamText(await GET(new Request("http://test.local/stream"), ctx(jobId))))
        .trimEnd()
        .split("\n\n")
        .filter((frame) => frame.startsWith("event: item"))
        .map((frame) => frame.split("\n")[1]!.slice("data: ".length));

    const liveJob = createBatch(items());
    const live = await itemData(liveJob.id);
    expect(verifyLabelMock).toHaveBeenCalledTimes(3);
    const liveByIndex = new Map(live.map((data) => [JSON.parse(data).index as number, data]));

    // The same rows, stored before a disconnect and never delivered.
    verifyLabelMock.mockClear();
    const storedJob = createBatch(items());
    setItemResult(storedJob, 0, fakeResult("review"));
    setItemError(storedJob, 1, "fixture error");
    setItemResult(storedJob, 2, fakeResult("review"));
    const replayed = await itemData(storedJob.id);
    expect(verifyLabelMock).not.toHaveBeenCalled();

    expect(replayed).toHaveLength(3);
    for (const data of replayed) {
      const row = JSON.parse(data) as Record<string, unknown>;
      const liveData = liveByIndex.get(row.index as number)!;
      const liveRow = JSON.parse(liveData) as Record<string, unknown>;
      expect(Object.keys(row)).toEqual(Object.keys(liveRow));
      for (const field of Object.keys(liveRow)) {
        expect(row[field], `index ${String(row.index)} field ${field}`).toEqual(liveRow[field]);
      }
      expect(data).toBe(liveData);
    }
  });

  it("deletes the batch from memory after a complete terminal stream", async () => {
    const job = createBatch([makeItem(0, "a.jpg")]);
    const resp = await GET(new Request("http://test.local/stream"), ctx(job.id));
    expect(resp.status).toBe(200);
    await streamText(resp);
    expect(getBatch(job.id)).toBeUndefined();
  });
});
