import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import Home from "@/app/page";

// The test covers the state handoff, not image decoding or a model reply.
vi.mock("@/lib/client-compress", () => ({ compressImageInBrowser: async (f: File) => f }));
afterEach(() => vi.restoreAllMocks());

const extractedFields = {
  brand_name: "Label reading",
  class_type: "Extracted style",
  abv_percent: 7,
  net_contents: { value: 500, unit: "ml" },
  producer: "Fixture works",
  country_of_origin: "Canada",
};

function mountReview(held: boolean) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const unexpected: string[] = [];
  const parses: { signal: AbortSignal | null | undefined; image: FormDataEntryValue | null }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url === "/api/health" || url === "/api/warmup") return Response.json({ ok: true, ready: true, notes: [] });
    if (url === "/api/application/parse") {
      parses.push({ signal: init?.signal, image: (init?.body as FormData).get("imageFilename") });
      if (held) await gate;
      return Response.json({
        source: "csv",
        fields: { brand_name: "Manifest reading", class_type: "Manifest style" },
        warnings: [],
        confidence: "high",
      });
    }
    if (url === "/api/extract") {
      return Response.json({
        extracted: Object.fromEntries(
          Object.entries(extractedFields).map(([k, value]) => [k, { value, confidence: 1 }]),
        ),
        imageQuality: "good",
        note: "Synthetic fixture",
        governmentWarning: {
          subscores: Object.fromEntries(
            ["text", "caps", "bold", "size"].map((k) => [k, { status: "pass", confidence: 1 }]),
          ),
        },
        timings: { total: 1 },
      });
    }
    unexpected.push(String(url));
    throw new Error(`Unexpected request: ${url}`);
  });
  const user = userEvent.setup({ applyAccept: false });
  const { container } = render(<Home />);
  return {
    user, unexpected, parses,
    stage: () => user.upload(
      container.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([webkitdirectory])')!,
      new File(["synthetic preview"], "Front.jpg", { type: "image/jpeg" }),
    ),
    choose: () => user.upload(
      screen.getByLabelText(/^Choose file/),
      new File(["brand_name\nManifest reading"], "old.csv", { type: "text/csv" }),
    ),
    delivered: () => act(async () => { release(); }),
  };
}

const brand = () => (screen.getByLabelText(/Brand name/) as HTMLInputElement).value;

it.each([
  ["settled", false],
  ["held until after continuation", true],
] as const)("extraction continuation retires a %s manifest", async (_label, held) => {
  const review = mountReview(held);
  await review.stage();
  await review.choose();
  await waitFor(() => expect(review.parses).toHaveLength(1));
  expect(review.parses[0]!.image).toBe("Front.jpg");
  if (held) expect(screen.getByText("old.csv").parentElement).toHaveTextContent("Parsing");
  else {
    expect(await screen.findByDisplayValue("Manifest reading")).toBeVisible();
    expect(screen.getByText("old.csv").parentElement).toHaveTextContent("Parsed old.csv via CSV");
  }

  await review.user.click(screen.getByRole("button", { name: /^Extract fields from the label only/ }));
  await review.user.click(await screen.findByRole("button", { name: "Now compare against application data" }));
  expect(await screen.findByDisplayValue("Label reading")).toBeVisible();
  // Soft assertions keep every symptom visible when the fix regresses.
  expect.soft(review.parses[0]!.signal?.aborted, "manifest request aborted").toBe(true);
  expect.soft(screen.queryByText("old.csv"), "manifest source after continuation").toBeNull();

  await review.delivered();
  expect.soft(brand(), "brand after manifest delivery").toBe("Label reading");
  expect.soft(screen.queryByText(/old\.csv/)?.parentElement?.textContent ?? null, "manifest source after delivery").toBeNull();
  expect.soft(screen.getByRole("form", { name: "Declared application data" })).toHaveFormValues({
    brand_name: "Label reading",
    class_type: "Extracted style",
    producer: "Fixture works",
    country_of_origin: "Canada",
  });
  expect(screen.getByLabelText(/^Choose file…$/)).toBeEnabled();
  expect(review.parses).toHaveLength(1);
  expect(review.unexpected).toEqual([]);
});

it("reset after continuation keeps the held manifest out of the next image", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const review = mountReview(true);
  await review.stage();
  await review.choose();
  await waitFor(() => expect(review.parses).toHaveLength(1));
  await review.user.click(screen.getByRole("button", { name: /^Extract fields from the label only/ }));
  await review.user.click(await screen.findByRole("button", { name: "Now compare against application data" }));
  expect(await screen.findByDisplayValue("Label reading")).toBeVisible();
  const preview = screen.getByAltText("Uploaded label preview").getAttribute("src");

  await review.user.click(screen.getByRole("button", { name: "Replace image" }));
  expect(revoke).toHaveBeenCalledWith(preview);
  await review.stage();
  await review.delivered();
  expect(screen.getByRole("form", { name: "Declared application data" })).toHaveFormValues({
    brand_name: "",
    class_type: "",
  });
  expect(screen.queryByText(/old\.csv/)).toBeNull();
  expect(review.parses).toHaveLength(1);
  expect(review.unexpected).toEqual([]);
});
