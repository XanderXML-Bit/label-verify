import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SingleResult } from "@/app/components/SingleResult";
import type { VerifyResponse } from "@/lib/types";
import type { FieldComparison } from "@/lib/matching";

// ─── Fixture helpers ───────────────────────────────────────────────────────
//
// Per-field FieldComparison fixtures. We build the minimum shape SingleResult
// reads (field, status, expected, actual, optional components) and cast the
// rest of the response.

function fc(
  field: string,
  status: FieldComparison["status"],
  expected: unknown,
  actual: unknown,
  components?: Record<string, FieldComparison["status"]>,
): FieldComparison {
  return {
    field,
    status,
    expected,
    actual,
    confidence: 0.9,
    ...(components ? { components } : {}),
  };
}

function passingResponse(): VerifyResponse {
  return {
    verdict: "pass",
    imageQuality: "good",
    fields: {
      brand_name: fc("brand_name", "pass", "Bluerose", "Bluerose"),
      class_type: fc("class_type", "pass", "Pale Ale", "Pale Ale"),
      abv_percent: fc("abv_percent", "pass", 6.0, 6.0),
      net_contents: fc(
        "net_contents",
        "pass",
        { value: 200, unit: "ml" },
        { value: 200, unit: "ml" },
      ),
      producer: fc("producer", "pass", "Bluerose Beverage Co.", "Bluerose Beverage Co."),
      country_of_origin: fc("country_of_origin", "pass", "USA", "USA"),
    },
    governmentWarning: {
      status: "pass",
      confidence: 0.95,
      subscores: {
        text: { status: "pass", confidence: 0.99 },
        caps: { status: "pass", confidence: 0.99 },
        bold: { status: "pass", confidence: 0.95 },
        size: { status: "pass", confidence: 0.95 },
      },
    },
    extracted: {} as VerifyResponse["extracted"],
    timings: { preprocess: 100, ocr: null, vision: 1200, matching: 50, total: 2300 },
    modelId: "mock:test",
    modelVersion: "mock-v1",
    modeUsed: "default",
    requiresHumanReview: false,
    reviewReasons: [],
  };
}

function failingResponseWithProducerComponents(): VerifyResponse {
  const base = passingResponse();
  return {
    ...base,
    verdict: "fail",
    fields: {
      ...base.fields,
      producer: fc(
        "producer",
        "fail",
        { name: "Marrow & Bone", city: "Boise" },
        { name: "Marrow Bone", city: "Boyse" },
        { name: "pass", street: "fail", city: "fail" },
      ),
    },
    governmentWarning: {
      ...base.governmentWarning,
      status: "pass",
    },
  };
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("SingleResult", () => {
  it("renders verdict, quality, and per-field rows for a pass response", () => {
    render(
      <SingleResult
        result={passingResponse()}
        imagePreviewUrl="blob:fake"
        onAnother={() => {}}
      />,
    );
    // PASS chips appear on the aggregate verdict, every passing field row,
    // and every passing government-warning subscore — there are many.
    expect(screen.getAllByLabelText("Verdict PASS").length).toBeGreaterThan(1);
    expect(screen.getByLabelText("Image quality Good")).toBeInTheDocument();
    // Each of the six declared fields gets a row labelled with its plain
    // name, never the internal key ("abv percent", "class type").
    expect(screen.getByText("Brand name")).toBeInTheDocument();
    expect(screen.getByText("Class / type")).toBeInTheDocument();
    expect(screen.getByText("Alcohol by volume")).toBeInTheDocument();
    expect(screen.getByText("Net contents")).toBeInTheDocument();
    expect(screen.getByText("Producer")).toBeInTheDocument();
    expect(screen.getByText("Country of origin")).toBeInTheDocument();
    expect(screen.queryByText(/abv percent|class type/i)).toBeNull();
    // Image preview alt text.
    expect(screen.getByAltText("Submitted label preview")).toBeInTheDocument();
  });

  it("renders the component-level breakdown for a fail response with producer components", () => {
    render(
      <SingleResult
        result={failingResponseWithProducerComponents()}
        imagePreviewUrl="blob:fake"
        onAnother={() => {}}
      />,
    );
    // Two FAIL chips are expected: the large aggregate one, plus a small
    // chip on the producer row itself.
    expect(screen.getAllByLabelText("Verdict FAIL")).toHaveLength(2);

    // The producer row should expose the per-component breakdown details.
    const summary = screen.getByText("Per-component breakdown");
    expect(summary).toBeInTheDocument();
    const details = summary.closest("details");
    expect(details).not.toBeNull();
    const list = within(details!).getByRole("list");
    expect(within(list).getByText(/name/i)).toBeInTheDocument();
    expect(within(list).getByText(/street/i)).toBeInTheDocument();
    expect(within(list).getByText(/city/i)).toBeInTheDocument();
  });

  it("calls onAnother when the 'Verify another label' button is clicked", async () => {
    const user = userEvent.setup();
    const onAnother = vi.fn();
    render(
      <SingleResult
        result={passingResponse()}
        imagePreviewUrl="blob:fake"
        onAnother={onAnother}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Verify another label" }));
    expect(onAnother).toHaveBeenCalledTimes(1);
  });

  // Design audit 2026-11-13: the result must take focus (the verdict sat
  // off the first screen on phones), and internal names must not leak.
  it("moves focus to the verdict when the result appears", () => {
    render(
      <SingleResult result={passingResponse()} imagePreviewUrl="blob:fake" onAnother={() => {}} />,
    );
    const card = screen.getByTestId("verdict-card");
    expect(document.activeElement).toBe(card);
    expect(card).toHaveAttribute("aria-label", "Check result: PASS");
  });

  it("shows ABV with a percent sign and confidence in plain words", () => {
    render(
      <SingleResult result={passingResponse()} imagePreviewUrl="blob:fake" onAnother={() => {}} />,
    );
    expect(screen.getAllByText("6%").length).toBe(2);
    expect(screen.queryByText(/conf \d/)).toBeNull();
    expect(screen.getAllByText("99% sure").length).toBeGreaterThan(0);
  });

  it("says 'blank on both' instead of 'pass' for an address part neither side has", () => {
    const base = passingResponse();
    const result: VerifyResponse = {
      ...base,
      fields: {
        ...base.fields,
        producer: fc(
          "producer",
          "pass",
          { name: "Mill Creek Beverage Co.", street: null, city: "Asheville", state: "NC", postal_code: null, country: "USA" },
          { name: "Mill Creek Beverage Co.", street: null, city: "Asheville", state: "NC", postal_code: null, country: null },
          { name: "pass", street: "pass", city: "pass", state: "pass", postal_code: "pass", country: "pass" },
        ),
      },
    };
    render(<SingleResult result={result} imagePreviewUrl="blob:fake" onAnother={() => {}} />);
    const items = screen
      .getByText("Per-component breakdown")
      .closest("details")!
      .querySelectorAll("li");
    const text = Array.from(items).map((li) => li.textContent);
    expect(text).toContain("Street: blank on both");
    expect(text).toContain("Postal code: blank on both");
    expect(text).toContain("Name: Pass");
    // Country is on the application only; the pass is real (implied USA).
    expect(text).toContain("Country: Pass");
  });
});

describe("SingleResult hand check", () => {
  const offered = (): VerifyResponse => ({
    ...passingResponse(),
    verdict: "review",
    handCheck: { minTypeMm: 3 },
  });
  const view = (result: VerifyResponse) => (
    <SingleResult result={result} imagePreviewUrl="blob:fake" onAnother={() => {}} />
  );

  it("shows the person's Pass only after both ticks, and keeps the tool result at Review", async () => {
    const user = userEvent.setup();
    const { rerender } = render(view(offered()));
    const size = screen.getByRole("checkbox", { name: /at least 3 mm/ });
    const weight = screen.getByRole("checkbox", { name: /is bold and the rest of the warning is not/ });
    expect(size).not.toBeChecked();
    expect(weight).not.toBeChecked();

    await user.click(size);
    expect(screen.queryByText("Your check: Pass")).toBeNull();
    await user.click(weight);
    expect(screen.getByText("Your check: Pass")).toBeInTheDocument();
    expect(screen.getByTestId("hand-check")).toHaveTextContent("This is your check, not the tool’s");
    expect(screen.getByRole("group", { name: "Check result: REVIEW" })).toBeInTheDocument();

    // Another label's result starts unticked.
    rerender(view(offered()));
    expect(screen.queryByText("Your check: Pass")).toBeNull();
    for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
  });

  it.each(["review", "fail"] as const)("offers nothing on a %s result without handCheck", (verdict) => {
    render(view({ ...passingResponse(), verdict }));
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText("Your check: Pass")).toBeNull();
  });
});
