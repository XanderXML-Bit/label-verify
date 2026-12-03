// Upload identity across stream replacement and reconnect
// (upgrade contract agents:t_93285c89, composition decision agents:t_bb73fd39).
//
// Job A uploads `0 seal.json`, `1 seal.png`, `2 orphan.png`, `3 seal.png`,
// `4 rill.json`, `5 rill.png`. Upload 2 is skipped. Output row 1 owns
// upload 3, not upload 1. The two `seal.png` twins must keep their own
// previews after a reconnect replays rows without `upload`. A filename
// never selects a preview.

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchView, type BatchReport, type BatchRow } from "@/app/components/BatchView";
import type { VerifyResponse } from "@/lib/types";

vi.mock("@/app/components/SingleResult", () => ({
  SingleResult: ({ imagePreviewUrl }: { imagePreviewUrl: string }) =>
    imagePreviewUrl ? (
      // eslint-disable-next-line @next/next/no-img-element -- test stub
      <img alt="Submitted label preview" src={imagePreviewUrl} />
    ) : (
      <p>No preview</p>
    ),
}));

type Listener = (ev: MessageEvent<string>) => void;

class StreamStub {
  static instances: StreamStub[] = [];
  static CLOSED = 2;
  url: string;
  readyState = 1;
  closed = false;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Listener[]>();
  constructor(url: string) {
    this.url = url;
    StreamStub.instances.push(this);
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener() {}
  close() {
    this.closed = true;
    this.readyState = StreamStub.CLOSED;
  }
  /** Delivers an event even after close, as a late callback would. */
  emit(type: string, data: unknown) {
    act(() => {
      for (const fn of this.listeners.get(type) ?? []) {
        fn(new MessageEvent(type, { data: JSON.stringify(data) }));
      }
    });
  }
  /** Delivers several events in one task, as one network chunk would. */
  emitAll(events: Array<[string, unknown]>) {
    act(() => {
      for (const [type, data] of events) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(new MessageEvent(type, { data: JSON.stringify(data) }));
        }
      }
    });
  }
  drop() {
    this.readyState = StreamStub.CLOSED;
    act(() => this.onerror?.());
  }
}

const RED = "blob:http://localhost/red";
const BLUE = "blob:http://localhost/blue";
const GREEN = "blob:http://localhost/green";
const ORPHAN = "blob:http://localhost/orphan";
const byUpload = [undefined, RED, ORPHAN, BLUE, undefined, GREEN];
const uploadIsImage = [false, true, true, true, false, true];
// Unique names would resolve by filename in the legacy fallback. The
// contract reader must not use it.
const byFilename = { "orphan.png": ORPHAN, "rill.png": GREEN };
const report: BatchReport = {
  submittedImages: 4,
  manifest: false,
  skippedImages: [{ image: "orphan.png", upload: 2, reason: "unmatched" }],
  pairingErrors: [],
};

function result(verdict: "pass" | "review" = "pass"): VerifyResponse {
  return {
    verdict,
    imageQuality: "good",
    fields: {} as VerifyResponse["fields"],
    governmentWarning: {} as VerifyResponse["governmentWarning"],
    extracted: {} as VerifyResponse["extracted"],
    timings: { preprocess: 1, ocr: null, vision: 1, matching: 1, total: 3 },
    modelId: "fixture",
    modelVersion: "1",
    modeUsed: "default",
    requiresHumanReview: false,
    reviewReasons: [],
  };
}

const pending = (n: number): BatchRow[] =>
  Array.from({ length: n }, (_, i) => ({ index: i, filename: `Label ${i + 1}`, status: "pending" as const }));

function view(batchId = "A", rows = pending(3)) {
  return (
    <BatchView
      key={batchId}
      batchId={batchId}
      rows={rows}
      onDone={() => undefined}
      imagePreviewByUpload={byUpload}
      imagePreviewByFilename={byFilename}
      uploadIsImage={uploadIsImage}
      report={report}
    />
  );
}

/** Thumbnail src for each table row, in row order; null means none. */
function thumbnails(): Array<string | null> {
  const table = screen.getByRole("region", { name: "Batch results table" });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((tr) => {
      const img = tr.querySelector("img");
      return img ? img.getAttribute("src") : null;
    });
}

function openDetail(rowIndex: number): string | null {
  const table = screen.getByRole("region", { name: "Batch results table" });
  const tr = within(table).getAllByRole("row")[rowIndex + 1]!;
  fireEvent.click(within(tr).getAllByRole("button", { name: /Open details/ }).at(-1)!);
  const img = screen.queryByAltText("Submitted label preview");
  const src = img ? img.getAttribute("src") : null;
  if (!img) expect(screen.getByText("No preview")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  return src;
}

const seal0 = { index: 0, filename: "seal.png", status: "done", result: result() };
const seal1 = { index: 1, filename: "seal.png", status: "done", result: result("review") };
const rill = { index: 2, filename: "rill.png", status: "error", error: "fixture error 33bb66" };

describe("BatchView upload binding", () => {
  beforeEach(() => {
    StreamStub.instances = [];
    // @ts-expect-error jsdom has no EventSource
    globalThis.EventSource = StreamStub;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    // @ts-expect-error installed above
    delete globalThis.EventSource;
    vi.restoreAllMocks();
  });

  it("keeps each same-name twin's own preview after a reconnect replays rows without upload", () => {
    render(view());
    const first = StreamStub.instances[0]!;
    first.emit("item", { ...seal0, upload: 1 });
    first.emit("item", { ...seal1, upload: 3 });
    expect(thumbnails()).toEqual([RED, BLUE, null]);

    first.drop();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(first.closed).toBe(true);
    const second = StreamStub.instances[1]!;
    expect(second.url).toBe("/api/verify/batch/A/stream");

    // An older stream writer replays stored rows without the field.
    second.emitAll([
      ["item", seal0],
      ["item", seal1],
      ["item", rill],
      ["done", { passed: 1, failed: 0, review: 1, errored: 1 }],
    ]);

    expect(thumbnails()).toEqual([RED, BLUE, null]);
    expect(screen.getAllByRole("row")).toHaveLength(4);
    expect(openDetail(0)).toBe(RED);
    expect(openDetail(1)).toBe(BLUE);
    expect(screen.getByText("3 / 3 complete · Done")).toBeInTheDocument();
  });

  it("applies every row delivered in the same chunk as done", () => {
    render(view());
    StreamStub.instances[0]!.emitAll([
      ["item", { ...seal0, upload: 1 }],
      ["item", { ...seal1, upload: 3 }],
      ["item", rill],
      ["done", { passed: 1, failed: 0, review: 1, errored: 1 }],
    ]);
    expect(screen.getByText("3 / 3 complete · Done")).toBeInTheDocument();
    expect(thumbnails()).toEqual([RED, BLUE, null]);
  });

  it("binds a row that first arrives unbound once a later event names its upload", () => {
    render(view());
    const stream = StreamStub.instances[0]!;
    stream.emit("item", rill);
    expect(thumbnails()).toEqual([null, null, null]);
    stream.emit("item", { ...rill, upload: 5 });
    expect(thumbnails()).toEqual([null, null, GREEN]);
  });

  it("ignores a retired connection's late events", () => {
    render(view());
    const first = StreamStub.instances[0]!;
    first.emit("item", { ...seal0, upload: 1 });
    first.drop();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    // A late callback from the closed stream claims the other twin.
    first.emit("item", { ...seal0, upload: 3, result: result("review") });
    first.emit("done", { passed: 9, failed: 0, review: 0, errored: 0 });
    expect(thumbnails()).toEqual([RED, null, null]);
    expect(screen.queryByText(/Done/)).not.toBeInTheDocument();
  });

  it("withholds a row's preview for the rest of the job after a conflicting upload", () => {
    render(view());
    const first = StreamStub.instances[0]!;
    first.emit("item", { ...seal0, upload: 1 });
    first.emit("item", { ...seal0, upload: 3 });
    expect(thumbnails()).toEqual([null, null, null]);
    // A later omission cannot restore it.
    first.emit("item", seal0);
    expect(thumbnails()).toEqual([null, null, null]);
    expect(openDetail(0)).toBeNull();
  });

  it("refuses an upload that another row already owns", () => {
    render(view());
    const stream = StreamStub.instances[0]!;
    stream.emit("item", { ...seal0, upload: 1 });
    stream.emit("item", { ...seal1, upload: 1 });
    expect(thumbnails()).toEqual([RED, null, null]);
  });

  it.each([
    ["a document", 0],
    ["a skipped image", 2],
    ["an out-of-range position", 9],
    ["null", null],
    ["a string", "1"],
    ["a negative sentinel", -1],
    ["a fraction", 1.5],
  ])("shows no preview when the stream names %s", (_label, upload) => {
    render(view());
    StreamStub.instances[0]!.emit("item", { ...seal0, upload });
    expect(thumbnails()).toEqual([null, null, null]);
  });

  it("ignores a stream row outside the job's declared count", () => {
    render(view());
    StreamStub.instances[0]!.emit("item", { ...seal0, index: 7, upload: 1 });
    expect(screen.getAllByRole("row")).toHaveLength(4);
    expect(thumbnails()).toEqual([null, null, null]);
  });

  it("starts a replacement job unbound and keeps the retired job's events out", () => {
    const { rerender } = render(view("A"));
    const a = StreamStub.instances[0]!;
    a.emit("item", { ...seal0, upload: 1 });
    expect(thumbnails()).toEqual([RED, null, null]);

    rerender(view("B"));
    expect(a.closed).toBe(true);
    const b = StreamStub.instances[1]!;
    expect(b.url).toBe("/api/verify/batch/B/stream");
    // Job B reuses row 0 without provenance. Job A's binding does not carry.
    b.emit("item", seal0);
    expect(thumbnails()).toEqual([null, null, null]);
    a.emit("item", { ...seal1, upload: 3 });
    expect(thumbnails()).toEqual([null, null, null]);
    b.emit("item", { ...seal0, upload: 3 });
    expect(thumbnails()).toEqual([BLUE, null, null]);
  });

  it("keeps inline rows' bindings when the same job's stream omits the field", () => {
    const inline: BatchRow[] = [
      { index: 0, filename: "seal.png", upload: 1, status: "done", result: result() },
      { index: 1, filename: "seal.png", upload: 3, status: "done", result: result("review") },
    ];
    render(view("A", inline));
    expect(StreamStub.instances).toHaveLength(0);
    expect(thumbnails()).toEqual([RED, BLUE]);
    expect(openDetail(1)).toBe(BLUE);
  });

  it("resolves an open detail view against the current row", () => {
    render(view());
    const stream = StreamStub.instances[0]!;
    stream.emit("item", { ...seal0, upload: 1 });
    const table = screen.getByRole("region", { name: "Batch results table" });
    const tr = within(table).getAllByRole("row")[1]!;
    fireEvent.click(within(tr).getAllByRole("button", { name: /Open details/ }).at(-1)!);
    expect(screen.getByAltText("Submitted label preview")).toHaveAttribute("src", RED);
    // A conflicting replacement withdraws the preview from the open detail too.
    stream.emit("item", { ...seal0, upload: 3 });
    expect(screen.queryByAltText("Submitted label preview")).not.toBeInTheDocument();
    expect(screen.getByText("No preview")).toBeInTheDocument();
  });
});
