/**
 * Hosted mode (S3/CloudFront + Cognito): config.json, the Cognito authorize/token/logout endpoints and
 * the API are all mocked, so the sign-in flow runs end to end in the browser without AWS.
 */
import { createHash } from "node:crypto";
import { expect, test, type Page, type Request } from "@playwright/test";
import type { Transaction } from "@risk-monitor/contracts/schemas";
import { analyzeResponse } from "./fixtures";

const ORIGIN = `http://127.0.0.1:${process.env.RM_E2E_PORT || 5173}`;
const AUTH = "https://auth.console.test";
const API = "https://api.console.test/prod/v1/analyze";
const CONFIG = {
  mode: "hosted",
  region: "eu-west-2",
  apiUrl: API,
  cognitoDomain: AUTH,
  clientId: "console-client-id",
  scopes: ["openid", "risk-monitor/analyze"],
};
const CORS = { "access-control-allow-origin": ORIGIN, "access-control-expose-headers": "x-request-id" };

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const fakeJwt = (claims: Record<string, unknown>) =>
  `${b64url({ alg: "RS256", kid: "test" })}.${b64url({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims })}.c2ln`;

interface Mock {
  authorizeUrls: URL[];
  tokenBodies: URLSearchParams[];
  apiCalls: { headers: Record<string, string>; body: { transactions: Transaction[] }; url: string }[];
  logoutUrls: URL[];
  requests: Request[];
}

const mockHosted = async (
  page: Page,
  opts: { groups?: string[]; apiStatus?: number; stateOverride?: string; tokenStatus?: number } = {},
): Promise<Mock> => {
  const m: Mock = { authorizeUrls: [], tokenBodies: [], apiCalls: [], logoutUrls: [], requests: [] };
  page.on("request", (r) => m.requests.push(r));
  const accessToken = fakeJwt({
    client_id: CONFIG.clientId,
    username: "demo-acme-bank",
    token_use: "access",
    scope: "openid risk-monitor/analyze",
    "cognito:groups": opts.groups ?? ["tenant-acme-bank"],
  });

  await page.route("**/config.json", (r) => r.fulfill({ json: CONFIG }));
  // Managed login: pretend the user typed their password and Cognito redirected back with a code.
  await page.route(`${AUTH}/oauth2/authorize?*`, (r) => {
    const url = new URL(r.request().url());
    m.authorizeUrls.push(url);
    const back = new URL(url.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", "auth-code-123");
    back.searchParams.set("state", opts.stateOverride ?? url.searchParams.get("state")!);
    return r.fulfill({ status: 302, headers: { location: back.toString() } });
  });
  await page.route(`${AUTH}/oauth2/token`, (r) => {
    m.tokenBodies.push(new URLSearchParams(r.request().postData() ?? ""));
    if (opts.tokenStatus) return r.fulfill({ status: opts.tokenStatus, headers: { "access-control-allow-origin": "*" }, json: { error: "invalid_grant" } });
    return r.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: { access_token: accessToken, id_token: fakeJwt({ token_use: "id" }), token_type: "Bearer", expires_in: 3600 },
    });
  });
  await page.route(`${AUTH}/logout?*`, (r) => {
    m.logoutUrls.push(new URL(r.request().url()));
    return r.fulfill({ contentType: "text/html", body: "<p>signed out</p>" });
  });
  await page.route(API, async (r) => {
    const req = r.request();
    if (req.method() === "OPTIONS") {
      return r.fulfill({
        status: 204,
        headers: { ...CORS, "access-control-allow-methods": "POST,OPTIONS", "access-control-allow-headers": "authorization,content-type,x-risk-monitor-channel" },
      });
    }
    const body = req.postDataJSON() as { transactions: Transaction[] };
    m.apiCalls.push({ headers: await req.allHeaders(), body, url: req.url() });
    if (opts.apiStatus && opts.apiStatus !== 200) {
      return r.fulfill({ status: opts.apiStatus, headers: CORS, json: { message: "Unauthorized" } });
    }
    // The real API derives the tenant from the token; the mock does the same.
    return r.fulfill({ headers: { ...CORS, "x-request-id": "req-hosted-1" }, json: analyzeResponse("acme-bank", body.transactions) });
  });
  return m;
};

const signIn = async (page: Page) => {
  await page.goto("/");
  await page.getByTestId("signin").click();
  await expect(page.getByTestId("signed-in-user")).toHaveText("demo-acme-bank");
};

test.describe("hosted console (Cognito sign-in, direct API calls)", () => {
  test("shows a sign-in screen instead of the console until the user signs in", async ({ page }) => {
    const m = await mockHosted(page);
    await page.goto("/");
    await expect(page.getByTestId("signin")).toBeVisible();
    await expect(page.getByTestId("analyze")).toHaveCount(0);
    // Hosted mode never touches the local credential-holding proxy.
    expect(m.requests.some((r) => new URL(r.url()).pathname.startsWith("/api/"))).toBe(false);
  });

  test("sign-in: authorization code + PKCE (S256) through managed login, code exchanged, URL cleaned", async ({ page }) => {
    const m = await mockHosted(page);
    await signIn(page);

    expect(m.authorizeUrls).toHaveLength(1);
    const a = m.authorizeUrls[0]!.searchParams;
    expect(a.get("response_type")).toBe("code");
    expect(a.get("client_id")).toBe("console-client-id");
    expect(a.get("redirect_uri")).toBe(`${ORIGIN}/`);
    expect(a.get("scope")).toBe("openid risk-monitor/analyze");
    expect(a.get("code_challenge_method")).toBe("S256");
    expect(a.get("state")).toMatch(/^[\w-]{16,}$/);

    expect(m.tokenBodies).toHaveLength(1);
    const t = m.tokenBodies[0]!;
    expect(t.get("grant_type")).toBe("authorization_code");
    expect(t.get("code")).toBe("auth-code-123");
    expect(t.get("client_id")).toBe("console-client-id");
    expect(t.get("redirect_uri")).toBe(`${ORIGIN}/`);
    expect(t.has("client_secret")).toBe(false);
    const verifier = t.get("code_verifier")!;
    expect(verifier).toMatch(/^[\w-]{43,128}$/);
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(a.get("code_challenge"));

    await expect(page).toHaveURL(`${ORIGIN}/`); // the code is not left in the address bar
  });

  test("tenant is read-only (from the token), the back-end selector and the inbox are hidden", async ({ page }) => {
    await mockHosted(page);
    await signIn(page);
    await expect(page.getByTestId("tenant-select")).toHaveValue("acme-bank");
    await expect(page.getByTestId("tenant-select")).toBeDisabled();
    await expect(page.getByTestId("target-select")).toHaveCount(0);
    await expect(page.getByTestId("inbox-hidden")).toBeVisible();
    await expect(page.getByTestId("inbox-events")).toHaveCount(0);
    await expect(page.getByText("connected")).toBeVisible();
  });

  test("analyze: calls the API directly with the bearer token; no tenant in the request", async ({ page }) => {
    const m = await mockHosted(page);
    await signIn(page);
    await page.getByTestId("channel-select").selectOption("canary");
    await page.getByTestId("analyze").click();
    await expect(page.getByTestId("summary")).toContainText("1 / 5");

    expect(m.apiCalls).toHaveLength(1);
    const call = m.apiCalls[0]!;
    expect(call.url).toBe(API);
    expect(call.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(call.headers["x-risk-monitor-channel"]).toBe("canary");
    expect(JSON.stringify(call.body)).not.toContain("tenant");
    expect(call.body.transactions).toHaveLength(5);
    // Scenarios of any tenant can be loaded; they are sent as the signed-in user's tenant.
    await page.getByTestId("scenario-select").selectOption("legit-monthly-rent");
    await expect(page.getByTestId("tenant-select")).toHaveValue("acme-bank");
  });

  test("a user in no tenant group cannot send batches", async ({ page }) => {
    const m = await mockHosted(page, { groups: ["readers"] });
    await signIn(page);
    await expect(page.getByText(/not assigned to a tenant/)).toBeVisible();
    await expect(page.getByTestId("analyze")).toBeDisabled();
    expect(m.apiCalls).toHaveLength(0);
  });

  test("a state mismatch aborts sign-in without exchanging the code", async ({ page }) => {
    const m = await mockHosted(page, { stateOverride: "forged-state-value" });
    await page.goto("/");
    await page.getByTestId("signin").click();
    await expect(page.getByTestId("signin-error")).toContainText("state mismatch");
    expect(m.tokenBodies).toHaveLength(0);
  });

  test("a rejected token offers to sign in again", async ({ page }) => {
    await mockHosted(page, { apiStatus: 401 });
    await signIn(page);
    await page.getByTestId("analyze").click();
    await expect(page.getByTestId("result-error")).toContainText("HTTP 401");
    await page.getByRole("button", { name: "Sign in again" }).click();
    await expect(page.getByTestId("signin-error")).toContainText("Sign in again");
  });

  test("the session survives a reload (sessionStorage) and sign-out goes through Cognito logout", async ({ page }) => {
    const m = await mockHosted(page);
    await signIn(page);
    await page.reload();
    await expect(page.getByTestId("signed-in-user")).toHaveText("demo-acme-bank");
    expect(m.tokenBodies).toHaveLength(1);

    await page.getByTestId("signout").click();
    await expect(page.getByText("signed out")).toBeVisible();
    const q = m.logoutUrls[0]!.searchParams;
    expect(q.get("client_id")).toBe("console-client-id");
    expect(q.get("logout_uri")).toBe(`${ORIGIN}/`);
    await page.goto("/");
    await expect(page.getByTestId("signin")).toBeVisible();
  });
});
