import { test, expect } from "@playwright/test";
import { isOfflineDemo } from "./demo-mode";

// ─── E2E: keyless public demo (owner decision 2026-11-08) ──────────────────
//
// In offline-demo mode the page states that no AI model or API key is
// used, the samples work in the default simple mode, the result is
// labelled as an offline sample, an upload explains why it is turned off,
// and the browser never talks to a model provider.

const PROVIDER_HOSTS =
  /generativelanguage\.googleapis\.com|api\.openai\.com|api\.anthropic\.com|openrouter\.ai/;

test.describe("Offline demo", () => {
  test.beforeEach(async ({ request }) => {
    test.skip(!(await isOfflineDemo(request)), "server runs live models");
  });

  test("notice, labelled sample result, and no provider traffic", async ({ page }) => {
    const providerRequests: string[] = [];
    page.on("request", (r) => {
      if (PROVIDER_HOSTS.test(r.url())) providerRequests.push(r.url());
    });
    await page.goto("/");
    await expect(page.getByTestId("offline-demo-notice")).toContainText(
      /no AI model calls and uses no API keys/i,
    );
    // Simple mode is the default; the samples must still be reachable.
    await page.getByRole("button", { name: /MATCHING sample/ }).click();
    await expect(
      page.getByRole("region", { name: /Verification result/i }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("offline-sample-note")).toContainText(
      /No AI model was called/,
    );
    const chip = await page
      .locator('[aria-label^="Verdict "]')
      .first()
      .getAttribute("aria-label");
    expect(chip).toBe("Verdict REVIEW");
    await expect(page.getByTestId("hand-check")).toBeVisible();
    expect(providerRequests).toEqual([]);
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    test(`offers no file picker the demo would refuse at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto("/");
      await expect(page.getByRole("button", { name: /MATCHING sample/ })).toBeVisible();
      await expect(page.getByRole("button", { name: /Choose (files|folder)/ })).toHaveCount(0);
      await expect(page.getByText(/Drop a label image/)).toBeHidden();
      await expect(
        page.getByRole("link", { name: "Run Label Verify on your computer" }),
      ).toHaveAttribute("href", /label-verify#run-it-locally$/);
    });
  }

  // The pickers are hidden here, so these cases drive the hidden zone
  // directly to prove the second guard still refuses files.
  for (const file of [
    { name: "my-label.png", type: "image/png", content: "synthetic image" },
    { name: "my-label.json", type: "application/json", content: '{"brand_name":"Visitor Brand"}' },
  ]) {
    test(`dropping ${file.name} sends no upload request`, async ({ page }) => {
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.postDataBuffer() || !["GET", "HEAD"].includes(request.method())) {
          writes.push(request.url());
        }
      });
      await page.goto("/");
      await expect(page.getByRole("button", { name: /^Reviewer:/ })).toBeVisible();
      const dataTransfer = await page.evaluateHandle(({ name, type, content }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([content], name, { type }));
        return transfer;
      }, file);
      const uploadArea = page.getByRole("region", { name: "Label upload area", includeHidden: true });
      await uploadArea.getByRole("button", { name: /^Choose files:/, includeHidden: true }).dispatchEvent("drop", { dataTransfer });
      await expect(page.getByTestId("offline-upload-blocked")).toHaveText(
        "This demo runs on the three samples. Your file was not uploaded.",
      );
      expect(writes).toEqual([]);
    });
  }

  test("API answers uploads with the offline-demo explanation", async ({ request }) => {
    const res = await request.post("/api/verify", {
      multipart: {
        image: { name: "x.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
        declared: "{}",
      },
    });
    expect(res.status()).toBe(503);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("offline-demo");
    expect(body.error).toMatch(/no AI model calls and uses no API keys/);
  });
});
