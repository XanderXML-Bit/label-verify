import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BatchView } from "@/app/components/BatchView";
import { triggerDownload } from "@/lib/export-result";
import type * as ExportResult from "@/lib/export-result";
import type { VerifyResponse } from "@/lib/types";

vi.mock("@/lib/export-result", async (original) => ({
  ...(await original<typeof ExportResult>()),
  triggerDownload: vi.fn(),
}));

const result = (): VerifyResponse => {
  const field = (name: string) => ({
    field: name,
    status: "pass" as const,
    expected: "a",
    actual: "a",
    confidence: 0.9,
  });
  const score = { status: "pass" as const, confidence: 0.9 };
  return {
    verdict: "review",
    imageQuality: "good",
    fields: {
      brand_name: field("brand_name"),
      class_type: field("class_type"),
      abv_percent: field("abv_percent"),
      net_contents: field("net_contents"),
      producer: field("producer"),
      country_of_origin: field("country_of_origin"),
    },
    governmentWarning: {
      status: "review",
      confidence: 0.9,
      subscores: { text: score, caps: score, bold: score, size: score },
    },
    handCheck: { minTypeMm: 2 },
    extracted: {} as VerifyResponse["extracted"],
    timings: { preprocess: 1, ocr: null, vision: 1, matching: 1, total: 3 },
    modelId: "mock",
    modelVersion: "mock",
    modeUsed: "default",
    requiresHumanReview: true,
    reviewReasons: ["Check by hand."],
  };
};

function renderBatch() {
  render(
    <BatchView
      batchId="b"
      rows={["first.jpg", "second.jpg"].map((filename, index) => ({
        index,
        filename,
        status: "done" as const,
        result: result(),
      }))}
      onDone={() => {}}
    />,
  );
  // The thumbnail is absent here, so each row has one "Open" button.
  return (name: string) => screen.getByRole("button", { name: `Open details for ${name}` });
}

describe("hand check in the batch drilldown", () => {
  it("starts unticked when a row is opened again after another", async () => {
    const user = userEvent.setup();
    const open = renderBatch();
    await user.click(open("first.jpg"));
    for (const box of screen.getAllByRole("checkbox")) await user.click(box);
    expect(screen.getByText("Your check: Pass")).toBeInTheDocument();

    await user.click(open("second.jpg"));
    await user.click(open("first.jpg"));
    expect(screen.queryByText("Your check: Pass")).toBeNull();
    for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
  });

  it("names the label in the exports that carry the reviewer's check", async () => {
    const user = userEvent.setup();
    const open = renderBatch();
    await user.click(open("second.jpg"));
    for (const box of screen.getAllByRole("checkbox")) await user.click(box);
    await user.click(screen.getByRole("button", { name: "Download this verification result as JSON" }));
    await user.click(screen.getByRole("button", { name: /this verification result as CSV/i }));

    const [json, csv] = vi.mocked(triggerDownload).mock.calls;
    expect(json![0]).toBe("second-result.json");
    expect(JSON.parse(json![1])).toMatchObject({
      filename: "second.jpg",
      reviewerCheck: { minTypeMm: 2 },
    });
    expect(csv![0]).toBe("second-result.csv");
    expect(csv![1]).toContain("second.jpg");
  });
});
