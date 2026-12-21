import { expect, test } from "@playwright/test";

// Real path: browser -> console proxy -> local gateway -> agent (stub LLM) -> mock webhook.
// Needs `docker compose up -d`; opt in with RM_E2E_LOCAL=1.
test.describe("console against the local docker compose stack", () => {
  test.skip(!process.env.RM_E2E_LOCAL, "set RM_E2E_LOCAL=1 with docker compose running");

  test("card-testing scenario is flagged and the tenant's webhook receives this run's events", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("target-select").selectOption("local");
    await expect(page.getByText("connected")).toBeVisible();
    await page.getByTestId("scenario-select").selectOption("fraud-card-testing");
    await page.getByTestId("analyze").click();

    await expect(page.getByTestId("summary").getByTestId("risk-badge")).toHaveText("high");
    await expect(page.getByTestId("findings").locator("tbody tr").first()).toContainText("TechZone Electronics Ltd");
    await expect(page.getByTestId("inbox-events").locator("li").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("inbox-events")).toContainText("api key ✓");
  });

  test("normal activity is not flagged and sends no webhook", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("target-select").selectOption("local");
    await page.getByTestId("scenario-select").selectOption("normal-acme-weekday");
    await page.getByTestId("analyze").click();
    await expect(page.getByTestId("summary")).toContainText("not needed");
    await expect(page.getByTestId("summary")).toContainText("0 / 5");
  });
});
