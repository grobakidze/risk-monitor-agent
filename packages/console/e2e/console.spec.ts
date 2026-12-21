import { expect, test } from "@playwright/test";
import { mockApi } from "./fixtures";

test.describe("console with a mocked API", () => {
  test("loads with a scenario, a connected back end and the scenario's tenant", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await expect(page.getByText("connected")).toBeVisible();
    await expect(page.getByTestId("scenario-select")).toHaveValue("fraud-card-testing");
    await expect(page.getByTestId("tenant-select")).toHaveValue("globex-pay");
    await expect(page.getByTestId("batch-table").locator("tbody tr")).toHaveCount(5);
    await expect(page.getByTestId("analyze")).toBeEnabled();
  });

  test("analyses a batch: summary, findings ordered by risk, webhook inbox for this run", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/");
    await page.getByTestId("analyze").click();

    await expect(page.getByTestId("summary")).toContainText("1 / 5");
    await expect(page.getByTestId("narrative")).toHaveText("Reviewed 5 transactions: 1 high.");
    const rows = page.getByTestId("findings").locator("tbody tr");
    await expect(rows).toHaveCount(5);
    await expect(rows.first().getByTestId("risk-badge")).toHaveText("high");
    await expect(rows.first()).toContainText("TechZone Electronics Ltd");
    await expect(rows.first()).toContainText("amount outlier");
    await expect(page.getByText("amazon.nova-lite-v1:0 → amazon.nova-pro-v1:0")).toBeVisible();

    await expect(page.getByTestId("inbox-events").locator("li")).toHaveCount(1);
    await expect(page.getByTestId("inbox-events")).toContainText("api key ✓");

    expect(api.analyzeCalls).toHaveLength(1);
    const call = api.analyzeCalls[0]!;
    expect(call.url.searchParams.get("target")).toBe("local");
    expect(call.url.searchParams.get("tenant")).toBe("globex-pay");
    expect(call.body.transactions[4]).toMatchObject({ transaction_id: "ct-5", amount: 1249, currency: "GBP" });
  });

  test("blocks invalid input with the API's own schema and recovers when fixed", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/");
    await page.getByLabel("Amount row 1").fill("-5");
    await expect(page.getByTestId("batch-issues")).toContainText("Row 1 · amount");
    await expect(page.getByTestId("analyze")).toBeDisabled();
    await page.getByLabel("Timestamp (ISO 8601) row 2").fill("yesterday");
    await expect(page.getByTestId("batch-issues")).toContainText("Row 2 · timestamp");

    await page.getByLabel("Amount row 1").fill("5");
    await page.getByLabel("Timestamp (ISO 8601) row 2").fill("2026-12-14T14:02:51Z");
    await expect(page.getByTestId("batch-issues")).toHaveCount(0);
    await expect(page.getByTestId("analyze")).toBeEnabled();
    expect(api.analyzeCalls).toHaveLength(0);
  });

  test("rejects duplicate transaction ids before sending", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.getByLabel("Txn ID row 2").fill("ct-1");
    await expect(page.getByTestId("batch-issues")).toContainText("unique");
    await expect(page.getByTestId("analyze")).toBeDisabled();
  });

  test("edits the batch as JSON and back", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Edit as JSON" }).click();
    const json = { transactions: [{ transaction_id: "j1", customer_id: "cust-9", amount: 12.5, currency: "EUR", merchant: "Café Uno", timestamp: "2026-12-20T10:00:00Z" }] };
    await page.getByLabel("Batch JSON").fill(JSON.stringify(json));
    await page.getByRole("button", { name: "Apply JSON" }).click();
    await expect(page.getByTestId("batch-table").locator("tbody tr")).toHaveCount(1);
    await expect(page.getByLabel("Merchant row 1")).toHaveValue("Café Uno");

    await page.getByRole("button", { name: "Edit as JSON" }).click();
    await page.getByLabel("Batch JSON").fill("{ not json");
    await page.getByRole("button", { name: "Apply JSON" }).click();
    await expect(page.locator(".json-mode .error-text")).toBeVisible();
  });

  test("adds and removes rows", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    const rows = page.getByTestId("batch-table").locator("tbody tr");
    await page.getByRole("button", { name: "+ Add transaction" }).click();
    await expect(rows).toHaveCount(6);
    await expect(page.getByLabel("Customer row 6")).toHaveValue("cust-g3");
    await page.getByRole("button", { name: "Remove row 1" }).click();
    await expect(rows).toHaveCount(5);
    await page.getByRole("button", { name: "Clear" }).click();
    await expect(rows).toHaveCount(0);
    await expect(page.getByTestId("analyze")).toBeDisabled();
  });

  test("shows the API's validation error", async ({ page }) => {
    await mockApi(page, {
      analyze: () => ({ status: 422, body: { error: { code: "validation_error", message: "request body failed validation", details: [{ path: "transactions.0.amount" }] } } }),
    });
    await page.goto("/");
    await page.getByTestId("analyze").click();
    await expect(page.getByTestId("result-error")).toContainText("HTTP 422");
    await expect(page.getByTestId("result-error")).toContainText("validation_error");
  });

  test("warns when the agent answered in degraded (signals-only) mode", async ({ page }) => {
    const { analyzeResponse } = await import("./fixtures");
    await mockApi(page, { analyze: (tenant, txs) => ({ status: 200, body: analyzeResponse(tenant, txs, { degraded: true }) }) });
    await page.goto("/");
    await page.getByTestId("analyze").click();
    await expect(page.getByText(/Degraded mode/)).toBeVisible();
  });

  test("sends the chosen release ring and back end", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/");
    await page.getByTestId("target-select").selectOption("aws");
    await page.getByTestId("channel-select").selectOption("canary");
    await page.getByTestId("analyze").click();
    await expect(page.getByTestId("summary")).toBeVisible();
    const call = api.analyzeCalls[0]!;
    expect(call.url.searchParams.get("target")).toBe("aws");
    expect(call.url.searchParams.get("channel")).toBe("canary");
  });

  test("tenant isolation: the inbox only ever asks for the selected tenant", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/");
    await page.getByTestId("analyze").click(); // globex-pay gets one event
    await expect(page.getByTestId("inbox-events").locator("li")).toHaveCount(1);

    await page.getByTestId("tenant-select").selectOption("acme-bank");
    await expect(page.getByTestId("inbox-empty")).toBeVisible();
    await expect(page.getByText("Webhook inbox · acme-bank")).toBeVisible();
    expect(api.receivedTenants.at(-1)).toBe("acme-bank");
  });

  test("loading a scenario switches to its tenant", async ({ page }) => {
    await mockApi(page);
    await page.goto("/");
    await page.getByTestId("scenario-select").selectOption("legit-monthly-rent");
    await expect(page.getByTestId("tenant-select")).toHaveValue("acme-bank");
    await expect(page.locator(".scenario-desc")).toContainText(/rent/i);
  });

  test("no credential in the browser: only same-origin calls, no Authorization header", async ({ page }) => {
    const api = await mockApi(page);
    await page.goto("/");
    await page.getByTestId("analyze").click();
    await expect(page.getByTestId("summary")).toBeVisible();
    for (const r of api.requests) {
      expect(new URL(r.url()).host).toBe(`127.0.0.1:${process.env.RM_E2E_PORT || 5173}`);
      expect(await r.headerValue("authorization")).toBeNull();
      expect(await r.headerValue("x-api-key")).toBeNull();
    }
  });
});
