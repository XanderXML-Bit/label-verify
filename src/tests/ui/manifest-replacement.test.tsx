import { File as NodeFile } from "node:buffer";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Home from "@/app/page";
import { POST } from "@/app/api/application/parse/route";
import * as demo from "@/lib/demo-mode";

const imageName = "Front.jpg";
const rows = {
  a: "Front.jpg,Aster,Amber,6,Canada,A works",
  tie: "east/Front.jpg,Tie east,Red,3,Italy,East\nwest/Front.jpg,Tie west,White,9,France,West",
  b: "Front.jpg,Birch,Porter,8,Ireland,",
};
type Selection = keyof typeof rows;

function manifest(id: Selection) {
  return new File([
    "filename,brand_name,class_type,abv_percent,country,producer\n",
    "Back.jpg,Wrong row,Other,2,Spain,Decoy\n", rows[id],
  ], `${id}.csv`, { type: "text/csv" });
}

beforeEach(async () => {
  // Use the same File and FormData implementations as Node's multipart decoder.
  const native = await new Response("", {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  }).formData();
  vi.stubGlobal("FormData", native.constructor);
  vi.stubGlobal("File", NodeFile);
  vi.spyOn(demo, "providerKey").mockReturnValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountReview(hold?: Selection) {
  const wire: { file: string | undefined; image: FormDataEntryValue | null; status: number }[] = [];
  const unexpected: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (url === "/api/warmup" || url === "/api/health") {
      return Response.json({ ok: true, ready: true, notes: [] });
    }
    if (url !== "/api/application/parse" || init?.method !== "POST" || !(init.body instanceof FormData)) {
      unexpected.push(String(url));
      throw new Error(`Unexpected request: ${url}`);
    }
    const req = new Request(`http://test.local${url}`, init);
    const parts = await req.clone().formData();
    const file = parts.get("file");
    const response = await POST(req);
    const filename = file instanceof File ? file.name : undefined;
    wire.push({ file: filename, image: parts.get("imageFilename"), status: response.status });
    // Hold delivery, not parsing. Even a superseded caller can receive a queued reply.
    if (hold && filename === `${hold}.csv`) await gate;
    return response;
  });
  const user = userEvent.setup({ applyAccept: false });
  const { container } = render(<Home />);
  function stage(...files: File[]) {
    const input = container.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([webkitdirectory])')!;
    return user.upload(input, files);
  }
  const image = new File(["synthetic preview"], imageName, { type: "image/jpeg" });
  return {
    image, stage, user,
    choose: (id: Selection) => user.upload(screen.getByLabelText(/^(Choose file…|Replace file)$/), manifest(id)),
    delivered: () => act(async () => { release(); }),
    async expectRequests(...ids: Selection[]) {
      await waitFor(() => expect(wire).toHaveLength(ids.length));
      expect(wire, JSON.stringify(wire)).toEqual(ids.map((id) => ({
        file: `${id}.csv`, image: imageName, status: id === "tie" ? 400 : 200,
      })));
      expect(unexpected).toEqual([]);
    },
  };
}

function declaration() {
  return screen.getByRole("form", { name: "Declared application data" });
}

const bFields = { brand_name: "Birch", class_type: "Porter", abv_percent: 8, country_of_origin: "Ireland", producer: "" };

it("prefills an ordinary first manifest for the staged image", async () => {
  const review = mountReview();
  await review.stage(review.image);
  await review.choose("b");
  await review.expectRequests("b");
  expect(await screen.findByDisplayValue("Birch")).toBeVisible();
  expect(declaration()).toHaveFormValues(bFields);
  expect(screen.getByText("b.csv").parentElement).toHaveTextContent("Parsed b.csv via CSV");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("retires A on rejection and fills B without replacing the review form", async () => {
  const review = mountReview("tie");
  await review.stage(review.image, manifest("a"));
  const form = declaration();
  await review.expectRequests("a");
  expect(await screen.findByDisplayValue("Aster")).toBeVisible();
  expect(form).toHaveFormValues({ brand_name: "Aster", class_type: "Amber", abv_percent: 6, country_of_origin: "Canada", producer: "A works" });
  await review.user.clear(screen.getByLabelText(/Class \/ type/));
  await review.user.type(screen.getByLabelText(/Class \/ type/), "Reviewer edit");
  await review.choose("tie");
  await review.expectRequests("a", "tie");
  expect(screen.getByText("tie.csv").parentElement).toHaveTextContent("Parsing");
  expect.soft(form).toHaveFormValues({ brand_name: "", class_type: "Reviewer edit", producer: "" });
  await review.delivered();
  const alert = await screen.findByRole("alert");
  expect(alert).toBeVisible();
  expect(alert).toHaveTextContent(`Multiple manifest rows match image "${imageName}"`);
  expect(alert).toHaveTextContent("Upload a manifest with only the intended row");
  expect.soft(form).toHaveFormValues({ brand_name: "", class_type: "Reviewer edit", abv_percent: null, country_of_origin: "USA", producer: "" });
  await review.choose("b");
  await review.expectRequests("a", "tie", "b");
  await waitFor(() => expect(screen.getByText("b.csv").parentElement).toHaveTextContent("Parsed b.csv via CSV"));
  expect(declaration()).toBe(form);
  expect(form).toHaveFormValues({ ...bFields, class_type: "Reviewer edit" });
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["a", "tie"] as const)("ignores a late %s response after the correction", async (older) => {
  const review = mountReview(older);
  await review.stage(review.image, manifest(older));
  await review.expectRequests(older);
  expect(screen.getByText(`${older}.csv`).parentElement).toHaveTextContent("Parsing");
  expect(screen.getByLabelText(/^Choose file…$/)).toBeEnabled();
  const form = declaration();
  await review.choose("b");
  await review.expectRequests(older, "b");
  expect(await screen.findByDisplayValue("Birch")).toBeVisible();
  await review.delivered();
  expect(declaration()).toBe(form);
  expect(form).toHaveFormValues(bFields);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(`${older}.csv`)).toBeNull();
  expect(screen.getByText("b.csv").parentElement).toHaveTextContent("Parsed b.csv via CSV");
});

it("allows an appended manifest to supersede a busy picker", async () => {
  const review = mountReview("tie");
  await review.stage(review.image);
  const form = declaration();
  await review.choose("tie");
  await review.expectRequests("tie");
  const picker = screen.getByLabelText(/^Choose file…$/);
  expect(picker).toBeDisabled();
  await review.user.upload(picker, manifest("a"));
  await review.stage(manifest("b"));
  await review.expectRequests("tie", "b");
  expect(await screen.findByDisplayValue("Birch")).toBeVisible();
  await review.delivered();
  expect(declaration()).toBe(form);
  expect(form).toHaveFormValues(bFields);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("b.csv").parentElement).toHaveTextContent("Parsed b.csv via CSV");
});

it("keeps the import when the staged image is selected again", async () => {
  const review = mountReview();
  await review.stage(review.image, manifest("a"));
  await review.expectRequests("a");
  const form = declaration();
  expect(await screen.findByDisplayValue("Aster")).toBeVisible();
  await review.user.clear(screen.getByLabelText(/Class \/ type/));
  await review.user.type(screen.getByLabelText(/Class \/ type/), "Reviewer edit");
  const aFields = { brand_name: "Aster", class_type: "Reviewer edit", abv_percent: 6, country_of_origin: "Canada", producer: "A works" };

  // The same File twice: "Add more files" dedupes it, so nothing is new.
  await review.stage(review.image);
  await review.stage(review.image);
  await review.expectRequests("a");
  expect(declaration()).toBe(form);
  expect(form).toHaveFormValues(aFields);
  expect(screen.getByText("a.csv").parentElement).toHaveTextContent("Parsed a.csv via CSV");
  expect(screen.getByAltText("Uploaded label preview")).toBeVisible();

  // A replacement manifest still supersedes the import afterwards.
  await review.choose("b");
  await review.expectRequests("a", "b");
  await waitFor(() => expect(screen.getByText("b.csv").parentElement).toHaveTextContent("Parsed b.csv via CSV"));
  expect(declaration()).toBe(form);
  expect(form).toHaveFormValues({ ...bFields, class_type: "Reviewer edit" });
  expect(screen.queryByText("a.csv")).toBeNull();
});

it("clears the import when the image is replaced and staged again", async () => {
  const review = mountReview();
  await review.stage(review.image, manifest("a"));
  await review.expectRequests("a");
  expect(await screen.findByDisplayValue("Aster")).toBeVisible();
  await review.user.click(screen.getByRole("button", { name: "Replace image" }));
  await review.stage(review.image);
  expect(screen.getByAltText("Uploaded label preview")).toBeVisible();
  expect(declaration()).toHaveFormValues({ brand_name: "", class_type: "", producer: "" });
  expect(screen.queryByText("a.csv")).toBeNull();
  await review.expectRequests("a");
});
