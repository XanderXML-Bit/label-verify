import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import Home from "@/app/page";

afterEach(() => vi.restoreAllMocks());

it("shows the manifest error for a combined upload and clears it after a successful retry", async () => {
  const error = 'Multiple manifest rows match image "Front.jpg".';
  const manifest = new File(["filename,brand_name\nFront.jpg,Aster\nFront.jpg,Birch"], "manifest.csv", {
    type: "text/csv",
  });
  const corrected = new File(["filename,brand_name\nFront.jpg,Aster"], "corrected.csv", {
    type: "text/csv",
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (input !== "/api/application/parse") return Response.json({ ok: true, ready: true, notes: [] });
    const form = init?.body as FormData;
    expect(form.get("imageFilename")).toBe("Front.jpg");
    if ((form.get("file") as File).name === manifest.name) {
      return Response.json({ code: "parse-failed", error }, { status: 400 });
    }
    return Response.json({ fields: { brand_name: "Aster" }, source: "csv", warnings: [], confidence: "high" });
  });

  const user = userEvent.setup({ applyAccept: false });
  const { container } = render(<Home />);
  const picker = container.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([webkitdirectory])')!;
  await user.upload(picker, [new File(["image"], "Front.jpg", { type: "image/jpeg" }), manifest]);
  expect(await screen.findByText(error, { exact: false })).toHaveAttribute("role", "alert");
  await user.upload(screen.getByLabelText(/^Choose file…$/), corrected);
  expect(await screen.findByDisplayValue("Aster")).toBeInTheDocument();
  expect(screen.queryByText(error, { exact: false })).toBeNull();
});
