import { defineConfig, devices } from "@playwright/test";

// Default: the console against a mocked /api (deterministic, no Docker, runs in CI).
// RM_E2E_LOCAL=1 also runs local-stack.spec.ts against `docker compose up` through the real proxy.
// RM_E2E_PORT=5174 runs on another port (e.g. while `npm run dev` already holds 5173).
const port = Number(process.env.RM_E2E_PORT || 5173);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 1000 } } }],
  webServer: {
    command: `npx vite --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
