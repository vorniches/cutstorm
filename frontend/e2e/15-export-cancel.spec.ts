import { test, expect } from "@playwright/test";
import { SAMPLE_LONG, uploadEnglish } from "./_helpers";

test("export can be cancelled from the export button", async ({ page }) => {
  await uploadEnglish(page, SAMPLE_LONG);
  await expect(page.getByTestId("segment-0")).toBeVisible({ timeout: 120_000 });

  let downloaded = false;
  page.on("download", () => {
    downloaded = true;
  });

  const button = page.getByTestId("export-button");
  await button.click();
  await expect(button).toContainText("Exporting…");

  await button.hover();
  await expect(button.locator(".export-cancel-action")).toBeVisible();
  await button.click();

  await expect(button).toHaveText("Export", { timeout: 30_000 });
  await expect(button).toBeEnabled();
  await expect(page.getByTestId("error-toast")).toHaveCount(0);
  expect(downloaded).toBe(false);
});
