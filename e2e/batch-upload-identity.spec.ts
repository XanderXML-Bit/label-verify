import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { test, expect, type Page, type Request } from "@playwright/test";
import { isOfflineDemo } from "./demo-mode";

// The batch route rate-limits by caller. Give each test its own address.
let caller = 0;
test.beforeEach(async ({ page }) => {
  caller += 1;
  await page.setExtraHTTPHeaders({ "x-forwarded-for": `198.18.${process.pid % 250}.${caller}` });
});

// ─── E2E: same-name twins keep their own previews across a reconnect ───────
//
// The batch POST and its stream are stubbed so the
// browser's own EventSource reconnect can be scripted. The stream names
// upload positions read from the multipart body the page actually sent,
// so each expected preview is tied to real upload bytes, not to a filename.

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** A valid 16×16 solid-colour PNG. */
function png(r: number, g: number, b: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 16 }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: 16 }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const declared = (brand: string) =>
  Buffer.from(
    JSON.stringify({
      brand_name: brand,
      class_type: "Pilsner",
      class_category: "beer",
      abv_percent: 5,
      net_contents: "12 fl_oz",
      producer: "Fixture Brewery",
      country_of_origin: "USA",
    }),
  );

const RED = png(200, 30, 30);
const BLUE = png(30, 30, 200);
const GREEN = png(30, 160, 60);
const ORPHAN = png(120, 120, 120);

const FILES = [
  { name: "seal.json", mimeType: "application/json", buffer: declared("Seal") },
  { name: "seal.png", mimeType: "image/png", buffer: RED },
  { name: "orphan.png", mimeType: "image/png", buffer: ORPHAN },
  { name: "seal.png", mimeType: "image/png", buffer: BLUE },
  { name: "rill.json", mimeType: "application/json", buffer: declared("Rill") },
  { name: "rill.png", mimeType: "image/png", buffer: GREEN },
];

/** Upload position of each file part in the multipart body, keyed by content hash. */
function uploadPositions(req: Request): Map<string, number> {
  const type = req.headers()["content-type"] ?? "";
  const boundary = /boundary=(.+)$/.exec(type)?.[1];
  const body = req.postDataBuffer();
  if (!boundary || !body) throw new Error("expected a multipart batch body");
  const positions = new Map<string, number>();
  const delimiter = Buffer.from(`--${boundary}`);
  let at = body.indexOf(delimiter);
  let files = 0;
  while (at >= 0) {
    const next = body.indexOf(delimiter, at + delimiter.length);
    if (next < 0) break;
    const part = body.subarray(at + delimiter.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    if (/filename="/.test(head)) {
      positions.set(sha(part.subarray(split + 4)), files);
      files += 1;
    }
    at = next;
  }
  return positions;
}

function result(verdict: "pass" | "review") {
  const ok = { status: "pass", confidence: 0.9 };
  return {
    verdict,
    imageQuality: "good",
    // The detail view reads every field comparison.
    fields: Object.fromEntries(
      ["brand_name", "class_type", "abv_percent", "net_contents", "producer", "country_of_origin"].map((field) => [
        field,
        { field, status: "pass", expected: "Seal", actual: "Seal", confidence: 0.9 },
      ]),
    ),
    governmentWarning: { ...ok, subscores: { text: ok, caps: ok, bold: ok, size: ok } },
    extracted: {},
    timings: { preprocess: 1, ocr: 1, vision: 1, matching: 1, total: 4 },
    modelId: "fixture",
    modelVersion: "1",
    modeUsed: "default",
    requiresHumanReview: false,
    reviewReasons: [],
  };
}

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** SHA-256 of the bytes behind each table thumbnail, in row order. */
async function thumbnailDigests(page: Page): Promise<Array<string | null>> {
  return page.evaluate(async () => {
    const table = document.querySelector('[aria-label="Batch results table"]')!;
    const rows = [...table.querySelectorAll("tbody tr")];
    return Promise.all(
      rows.map(async (tr) => {
        const img = tr.querySelector("img");
        if (!img) return null;
        const bytes = await (await fetch(img.src)).arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      }),
    );
  });
}

for (const viewport of [
  { width: 320, height: 740 },
  { width: 1280, height: 900 },
]) {
  test(`twins keep their own previews after a stream reconnect at ${viewport.width}px`, async ({ page, request }) => {
    test.skip(await isOfflineDemo(request), "the offline demo does not upload");
    await page.setViewportSize(viewport);

    let positions = new Map<string, number>();
    await page.route("**/api/verify/batch", async (route) => {
      positions = uploadPositions(route.request());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ batchId: "job-a", count: 3, pairingErrors: [], inline: false }),
      });
    });
    const streamRequests: number[] = [];
    await page.route("**/api/verify/batch/job-a/stream", async (route) => {
      streamRequests.push(Date.now());
      const red = positions.get(sha(RED));
      const blue = positions.get(sha(BLUE));
      const seal0 = { index: 0, filename: "seal.png", status: "done", result: result("pass") };
      const seal1 = { index: 1, filename: "seal.png", status: "done", result: result("review") };
      const rill = { index: 2, filename: "rill.png", status: "error", error: "fixture error" };
      // First connection: fresh rows that name their uploads, then the body
      // ends without `done`, so the browser reconnects on its own.
      // Second connection: an older writer replays stored rows without
      // `upload`, then finishes.
      const body =
        streamRequests.length === 1
          ? "retry: 50\n\n" +
            frame("start", { count: 3 }) +
            frame("item", { ...seal0, upload: red }) +
            frame("item", { ...seal1, upload: blue })
          : frame("start", { count: 3 }) +
            frame("item", seal0) +
            frame("item", seal1) +
            frame("item", rill) +
            frame("done", { passed: 1, failed: 0, review: 1, errored: 1 });
      await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body });
    });

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.goto("/");
    await page.setInputFiles('input[type="file"]', FILES);
    await page.getByRole("button", { name: /Verify batch|Verify all/i }).first().click();

    await expect(page.getByText("3 / 3 complete · Done")).toBeVisible({ timeout: 15_000 });
    expect(streamRequests.length).toBe(2);
    expect(positions.get(sha(RED))).not.toBe(positions.get(sha(BLUE)));

    // Row 0 shows the red twin, row 1 the blue twin. The unique rill.png
    // row first arrived without provenance, so it gets no image, even
    // though its filename is unique.
    expect(await thumbnailDigests(page)).toEqual([sha(RED), sha(BLUE), null]);

    // Detail views use the same resolver.
    const rows = page.getByRole("region", { name: "Batch results table" }).locator("tbody tr");
    for (const [i, expected] of [[0, sha(RED)], [1, sha(BLUE)]] as const) {
      await rows.nth(i).getByRole("button", { name: "Open details for seal.png" }).last().click();
      await page.waitForTimeout(300);
      expect(pageErrors).toEqual([]);
      const src = await page.getByAltText(/submitted label|label preview/i).first().getAttribute("src");
      const digest = await page.evaluate(async (url) => {
        const bytes = await (await fetch(url!)).arrayBuffer();
        const d = await crypto.subtle.digest("SHA-256", bytes);
        return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
      }, src);
      expect(digest).toBe(expected);
      await page.getByRole("button", { name: "Close" }).click();
    }
    await page.screenshot({ path: `test-results/twins-reconnect-${viewport.width}.png`, fullPage: true });
  });
}

test("Cancel retires the pasted batch manifest", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  await page.goto("/");
  const images = FILES.filter((f) => f.mimeType === "image/png").slice(0, 2);
  await page.setInputFiles('input[type="file"]', images);
  const manifest = page.getByRole("textbox", { name: /Batch manifest/i });
  if (!(await manifest.isVisible())) await page.getByText(/paste a CSV\/JSON manifest/i).click();
  await manifest.fill('[{"filename":"seal.png","brand_name":"Retired batch"}]');
  await page.getByRole("button", { name: "Cancel" }).click();

  await page.setInputFiles('input[type="file"]', images);
  const fresh = page.getByRole("textbox", { name: /Batch manifest/i });
  if (!(await fresh.isVisible())) await page.getByText(/paste a CSV\/JSON manifest/i).click();
  await expect(fresh).toHaveValue("");
});

// ─── Real batch route: skipped images keep their upload and actual reason ──
//
// No stub here. The dev server runs without provider keys, so the one
// valid row reaches the verifier and comes back as an error row; nothing
// is billed. The notice must name each skipped image with its real reason.

const ok = declared("Okra");
const CLAY = png(150, 90, 40);
const OKRA = png(40, 150, 90);
const STRAY = png(90, 40, 150);
const blankBrand = Buffer.from(JSON.stringify({ ...JSON.parse(declared("x").toString()), brand_name: "" }));

for (const viewport of [
  { width: 320, height: 740 },
  { width: 768, height: 1024 },
  { width: 1280, height: 900 },
]) {
  test(`automatic pairing names a matched-invalid image apart from an unmatched one at ${viewport.width}px`, async ({ page, request }) => {
    test.skip(await isOfflineDemo(request), "the offline demo does not upload");
    await page.setViewportSize(viewport);
    await page.goto("/");
    await page.setInputFiles('input[type="file"]', [
      { name: "clay.png", mimeType: "image/png", buffer: CLAY },
      { name: "clay.json", mimeType: "application/json", buffer: blankBrand },
      { name: "okra.png", mimeType: "image/png", buffer: OKRA },
      { name: "okra.json", mimeType: "application/json", buffer: ok },
      { name: "stray.png", mimeType: "image/png", buffer: STRAY },
    ]);
    // Positions come from the multipart body the page actually sent. The
    // request continues unchanged to the real route.
    let at = new Map<string, number>();
    await page.route("**/api/verify/batch", async (route) => {
      at = uploadPositions(route.request());
      await route.continue();
    });
    const response = page.waitForResponse((r) => r.url().endsWith("/api/verify/batch") && r.request().method() === "POST");
    await page.getByRole("button", { name: /Verify batch|Verify all/i }).first().click();
    const sent = await response;
    expect(sent.status()).toBe(200);
    const body = (await sent.json()) as {
      pairing: { skippedImages: Array<{ image: string; upload: number; reason: string }> };
      results: Array<{ filename: string; upload: number }>;
    };
    expect(body.pairing.skippedImages.map((x) => [x.image, x.upload, x.reason])).toEqual(
      [
        ["clay.png", at.get(sha(CLAY)), "matched-invalid"],
        ["stray.png", at.get(sha(STRAY)), "unmatched"],
      ].sort((a, b) => (a[1] as number) - (b[1] as number)),
    );
    expect(body.results.map((r) => [r.filename, r.upload])).toEqual([["okra.png", at.get(sha(OKRA))]]);

    const notice = page.getByRole("region", { name: "Images not verified" });
    await expect(notice).toContainText("3 images submitted · 1 sent to the verifier · 2 not verified");
    await expect(notice).toContainText(/clay\.png: Matched application clay\.json has invalid or missing fields/);
    await expect(notice).toContainText("stray.png: no application document matches this filename.");
    await expect(notice).not.toContainText("clay.png: no application document matches");
    await page.screenshot({ path: `test-results/skipped-automatic-${viewport.width}.png`, fullPage: true });
  });

  test(`a pasted row that fails validation is not reported as unmatched at ${viewport.width}px`, async ({ page, request }) => {
    test.skip(await isOfflineDemo(request), "the offline demo does not upload");
    await page.setViewportSize(viewport);
    await page.goto("/");
    await page.setInputFiles('input[type="file"]', [
      { name: "clay.png", mimeType: "image/png", buffer: CLAY },
      { name: "okra.png", mimeType: "image/png", buffer: OKRA },
      { name: "stray.png", mimeType: "image/png", buffer: STRAY },
    ]);
    const base = JSON.parse(ok.toString()) as Record<string, unknown>;
    const manifest = page.getByRole("textbox", { name: /Batch manifest/i });
    if (!(await manifest.isVisible())) await page.getByText(/paste a CSV\/JSON manifest/i).click();
    await manifest.fill(
      JSON.stringify([
        { filename: "CLAY.webp", ...base, brand_name: "" },
        { filename: "okra.png", ...base },
      ]),
    );
    let at = new Map<string, number>();
    await page.route("**/api/verify/batch", async (route) => {
      at = uploadPositions(route.request());
      await route.continue();
    });
    const response = page.waitForResponse((r) => r.url().endsWith("/api/verify/batch") && r.request().method() === "POST");
    await page.getByRole("button", { name: /Submit with pasted manifest/i }).click();
    const sent = await response;
    expect(sent.status()).toBe(200);
    const body = (await sent.json()) as {
      pairing: { skippedImages: Array<{ image: string; upload: number; reason: string }> };
    };
    expect(body.pairing.skippedImages.map((x) => [x.image, x.upload, x.reason])).toEqual(
      [
        ["clay.png", at.get(sha(CLAY)), "matched-invalid"],
        ["stray.png", at.get(sha(STRAY)), "unmatched"],
      ].sort((a, b) => (a[1] as number) - (b[1] as number)),
    );

    const notice = page.getByRole("region", { name: "Images not verified" });
    await expect(notice).toContainText("3 images submitted · 1 sent to the verifier · 2 not verified");
    await expect(notice).toContainText(/clay\.png: Manifest row 1 \(CLAY\.webp\): declared fields invalid \(brand_name/);
    await expect(notice).toContainText("stray.png: no manifest row names this image.");
    await expect(notice).not.toContainText("clay.png: no manifest row names this image");
    await page.screenshot({ path: `test-results/skipped-pasted-${viewport.width}.png`, fullPage: true });
  });
}

test("closed pasted session cannot replace newly staged batch", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  await page.addInitScript(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body) {
      if (body instanceof FormData && body.has("manifest")) {
        this.addEventListener("loadend", () => {
          document.documentElement.dataset.batchSettled = String(this.status);
        }, { once: true });
      }
      send.call(this, body);
    };
  });
  let release!: () => void;
  const wait = new Promise<void>(r => {release = r});
  let received!: () => void;
  const reached = new Promise<void>(r => {received = r});
  await page.route("**/api/verify/batch", async route => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    received(); await wait;
    await route.fulfill({response});
  });
  const img = (name:string, buffer:Buffer) => ({name,mimeType:"image/png",buffer});
  const input = page.locator('input[type="file"]').first();
  await page.goto("/");
  await input.setInputFiles([img("earlier.png", RED), img("other.png", BLUE)]);
  await page.getByText(/paste a CSV\/JSON manifest/i).click();
  const manifest = page.getByRole("textbox", {name:/Batch manifest/i});
  await manifest.fill(JSON.stringify([{...JSON.parse(ok.toString()),filename:"earlier.png"}]));
  await page.getByRole("button", {name:/Submit with pasted manifest/i}).click();
  await reached;
  await page.getByRole("button",{name:"Cancel",exact:true}).click();
  await input.setInputFiles([img("current.png", GREEN), img("second.png", ORPHAN)]);
  await page.getByText(/paste a CSV\/JSON manifest/i).click();
  await expect(manifest).toHaveValue("");
  await manifest.fill("current reviewer edit");
  release();
  await expect(page.locator("html")).toHaveAttribute("data-batch-settled", /^(0|200)$/);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole("row").filter({ hasText: "earlier.png" })).toHaveCount(0);
  await expect(manifest).toHaveValue("current reviewer edit");
});

test("pairing report reaches the streamed result view", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  let positions: Map<string,number>;
  await page.route("**/api/verify/batch", async route => {
    positions = uploadPositions(route.request());
    await route.fulfill({json:{batchId:"review",count:1,inline:false,
      pairing:{submittedImages:2,mode:"auto-stem",skippedImages:[
        {image:"orphan.png",upload:positions.get(sha(ORPHAN)),reason:"unmatched"}]}}});
  });
  await page.route("**/api/verify/batch/review/stream", route => route.fulfill({
    contentType:"text/event-stream",body:frame("item",{index:0,filename:"seal.png",status:"done",
      result:result("pass"),upload:positions.get(sha(ORPHAN))})+frame("done",{passed:1,failed:0,review:0,errored:0})}));
  await page.goto("/");
  await page.setInputFiles('input[type="file"]', [FILES[0],FILES[1],FILES[2]]);
  await page.getByRole("button",{name:/Verify batch/i}).first().click();
  await expect(page.getByText("1 / 1 complete · Done")).toBeVisible();
  const digests = await thumbnailDigests(page);
  expect(digests).toEqual([null]);
});

test("an all-rejected manifest explains the row and retains the edits", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  await page.goto("/");
  await page.setInputFiles('input[type="file"]', [{name:"clay.png",mimeType:"image/png",buffer:CLAY},
    {name:"stray.png",mimeType:"image/png",buffer:STRAY}]);
  await page.getByText(/paste a CSV\/JSON manifest/i).click();
  const manifest = page.getByRole("textbox",{name:/Batch manifest/i});
  const invalid=JSON.stringify([{...JSON.parse(blankBrand.toString()),filename:"CLAY.webp"}]);
  await manifest.fill(invalid);
  const sent = page.waitForResponse(r=>r.url().endsWith("/api/verify/batch"));
  await page.getByRole("button",{name:/Submit with pasted manifest/i}).click();
  const response=await sent;
  expect(response.status()).toBe(400);
  const body=await response.json();
  expect(body.pairing.skippedImages).toHaveLength(2);
  await expect(manifest).toHaveValue(invalid);
  const alert=page.getByRole("alert").filter({hasText:"Batch upload failed"});
  await expect(alert).toBeVisible();
  const alertText=await alert.innerText();
  const fixed=JSON.stringify([{...JSON.parse(ok.toString()),filename:"CLAY.webp"}]);
  await manifest.fill(fixed);
  const second = page.waitForResponse(r=>r.url().endsWith("/api/verify/batch"));
  await page.getByRole("button",{name:/Submit with pasted manifest/i}).click();
  expect((await second).status()).toBe(200);
  expect(alertText).toMatch(/clay\.png[^\n]*brand_name/i);
  expect(alertText).toMatch(/stray\.png[^\n]*no manifest row/i);
});

test("a conflict cannot release the first twin's upload to another row", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  let positions: Map<string,number>;
  await page.route("**/api/verify/batch", async route => {
    positions=uploadPositions(route.request());
    await route.fulfill({json:{inline:false, count:2, batchId:"duplicate"}});
  });
  await page.route("**/api/verify/batch/duplicate/stream", route => {
    const row = {filename:"seal.png",status:"done",result:result("pass")};
    const red=positions.get(sha(RED)), blue=positions.get(sha(BLUE));
    return route.fulfill({contentType:"text/event-stream",body:
      frame("item",{...row,index:0,upload:red})+frame("item",{...row,index:0,upload:blue})+
      frame("item",{...row,index:1,upload:red})+frame("done",{passed:2,failed:0,review:0,errored:0})});
  });
  await page.goto("/");
  await page.setInputFiles('input[type="file"]', [FILES[0],FILES[1],FILES[3]]);
  await page.getByRole("button",{name:/Verify batch/i}).first().click();
  await expect(page.getByText("2 / 2 complete · Done")).toBeVisible();
  const digests=await thumbnailDigests(page);
  expect(digests).toEqual([null,null]);
});

test("accepted PNG with a MIME type and no extension keeps its preview", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  await page.goto("/");
  await page.setInputFiles('input[type="file"]', [
    {name:"okra",mimeType:"image/png",buffer:OKRA},
    {name:"okra.json",mimeType:"application/json",buffer:ok},
    {name:"clay.png",mimeType:"image/png",buffer:CLAY},
    {name:"clay.json",mimeType:"application/json",buffer:ok}
  ]);
  const response = page.waitForResponse(r=>r.url().endsWith("/api/verify/batch"));
  await page.getByRole("button",{name:/Verify batch/i}).first().click();
  const res=await response; expect(res.status()).toBe(200);
  const body=await res.json();
  expect(body.results.length).toBe(2);
  await expect(page.getByText("2 / 2 complete · Done")).toBeVisible();
  const digests=await thumbnailDigests(page);
  const i = body.results.findIndex((row: { filename: string }) => row.filename === "okra");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(digests[1 - i]).toBe(sha(CLAY));
  expect(digests[i]).toBe(sha(OKRA));
});

// ─── Cross-mode: a rejected batch's pasted rows never reach a later batch ──
//
// Replacing a rejected batch with more images keeps the pasted rows so
// the reviewer can fix and resubmit. Replacing it with one image leaves
// batch mode, which retires them. The single-image import and the
// reviewer's manual edit stay in place, and the next batch request
// carries only rows the reviewer wrote for that batch.

test("a single-image correction retires the rejected batch's pasted rows", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  const img = (name: string, buffer: Buffer) => ({ name, mimeType: "image/png", buffer });
  const csv = (name: string, lines: string) => ({
    name,
    mimeType: "text/csv",
    buffer: Buffer.from(`filename,brand_name,class_type,abv_percent,country,producer\n${lines}`),
  });
  const row = (filename: string, brand: string) => ({ ...JSON.parse(declared(brand).toString()), filename });
  const retired = JSON.stringify([row("front.png", "Retired batch")]);
  const input = page.locator('input[type="file"][multiple]:not([webkitdirectory])').first();
  const manifest = page.getByRole("textbox", { name: /Batch manifest/i });
  const openPaste = async () => {
    if (!(await manifest.isVisible())) await page.getByText(/paste a CSV\/JSON manifest/i).click();
  };
  const submitRejected = async () => {
    const sent = page.waitForResponse((r) => r.url().endsWith("/api/verify/batch") && r.request().method() === "POST");
    await page.getByRole("button", { name: /Submit with pasted manifest/i }).click();
    expect((await sent).status()).toBe(400);
    await expect(page.getByText("Batch upload failed", { exact: true })).toBeVisible();
  };

  await page.goto("/");
  await input.setInputFiles([img("first.png", RED), img("second.png", BLUE)]);
  await openPaste();
  await manifest.fill(retired);
  await submitRejected();

  // Same-batch replacement keeps the pasted rows for another attempt.
  await input.setInputFiles([img("third.png", GREEN), img("fourth.png", ORPHAN)]);
  await openPaste();
  await expect(manifest).toHaveValue(retired);
  await submitRejected();

  // One image plus an ambiguous CSV leaves batch mode.
  await input.setInputFiles([img("front.png", CLAY), csv("tie.csv", "east/front.png,East,Red,3,Italy,East\nwest/front.png,West,White,9,France,West")]);
  await expect(page.getByText(/Multiple manifest rows match image/i)).toBeVisible();
  const type = page.getByLabel(/Class \/ type/);
  await type.fill("Manual edit");
  await page
    .getByLabel(/^Choose file…$/)
    .setInputFiles(csv("current.csv", "back.png,Back,Other,4,Spain,Back\nfront.png,Current single,Amber,6,Canada,Current"));
  await expect(page.getByLabel(/Brand name/i)).toHaveValue("Current single");
  await expect(type).toHaveValue("Manual edit");

  // Adding a second image starts a new batch with no pasted rows.
  let body = "";
  await page.route("**/api/verify/batch", async (route) => {
    body = route.request().postDataBuffer()?.toString("latin1") ?? "";
    await route.fulfill({ status: 400, json: { error: "Stubbed: request captured." } });
  });
  await input.setInputFiles(img("extra.png", STRAY));
  await openPaste();
  await expect(manifest).toHaveValue("");
  const current = JSON.stringify([row("extra.png", "Current batch")]);
  await manifest.fill(current);
  await page.getByRole("button", { name: /Submit with pasted manifest/i }).click();
  await expect(page.getByText("Batch upload failed", { exact: true })).toBeVisible();
  expect(body).toContain('filename="front.png"');
  expect(body).toContain('filename="extra.png"');
  expect(body).toContain(current);
  expect(body).not.toContain("Retired batch");
});

test("New batch after a finished batch starts with no pasted rows", async ({ page, request }) => {
  test.skip(await isOfflineDemo(request), "the offline demo does not upload");
  // Inline results are the deployed shape. They settle every row at once.
  await page.route("**/api/verify/batch", (route) =>
    route.fulfill({
      json: {
        batchId: "finished",
        count: 1,
        inline: true,
        results: [{ index: 0, filename: "seal.png", upload: 0, status: "done", result: result("pass") }],
        summary: { passed: 1, failed: 0, review: 0, errored: 0 },
      },
    }),
  );
  const images = [FILES[1], FILES[2]];
  await page.goto("/");
  await page.setInputFiles('input[type="file"]', images);
  await page.getByText(/paste a CSV\/JSON manifest/i).click();
  const manifest = page.getByRole("textbox", { name: /Batch manifest/i });
  await manifest.fill('[{"filename":"seal.png","brand_name":"Finished batch"}]');
  await page.getByRole("button", { name: /Submit with pasted manifest/i }).click();
  await expect(page.getByText("1 / 1 complete · Done")).toBeVisible();
  await page.getByRole("button", { name: "New batch", exact: true }).click();
  await expect(page.locator("#page-heading")).toBeFocused();
  await page.setInputFiles('input[type="file"]', images);
  await page.getByText(/paste a CSV\/JSON manifest/i).click();
  await expect(manifest).toHaveValue("");
});
