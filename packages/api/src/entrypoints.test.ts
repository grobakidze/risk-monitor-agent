import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { APIGatewayProxyEvent, LambdaFunctionURLEvent } from "aws-lambda";
import type { AnalyzeHandler, AnalyzeInput } from "./core.js";
import { createRestHandler } from "./lambda.js";
import { createFunctionUrlHandler, verifierFromEnv } from "./function-url.js";
import { createGateway, parseLocalTokens, DEFAULT_LOCAL_TOKENS } from "./local-gateway.js";
import type { Server } from "node:http";

const fakeCore = () => {
  const seen: AnalyzeInput[] = [];
  const analyze: AnalyzeHandler = async (input) => {
    seen.push(input);
    return { statusCode: 200, headers: { "content-type": "application/json" }, body: '{"ok":true}' };
  };
  return { seen, analyze: () => analyze };
};

describe("lambda.ts (API Gateway REST + Cognito authorizer)", () => {
  const restEvent = (
    claims: Record<string, unknown> | undefined,
    body = '{"transactions":[]}',
    b64 = false,
    headers: Record<string, string> = {},
  ) =>
    ({
      body: b64 ? Buffer.from(body).toString("base64") : body,
      isBase64Encoded: b64,
      headers,
      requestContext: { requestId: "apigw-req-1", authorizer: claims ? { claims } : undefined },
    }) as unknown as APIGatewayProxyEvent;
  const opts = { consoleClientIds: new Set(["console-client"]), corsOrigins: new Set(["https://console.example"]) };

  it("takes client_id from authorizer claims and forwards body and request id", async () => {
    const { seen, analyze } = fakeCore();
    const h = createRestHandler(analyze);
    const r = await h(restEvent({ client_id: "client-acme", scope: "risk-monitor/analyze" }, '{"a":1}', true));
    expect(r.statusCode).toBe(200);
    expect(seen[0]).toMatchObject({ clientId: "client-acme", rawBody: '{"a":1}', requestId: "apigw-req-1" });
  });

  it("401 when the claim is missing", async () => {
    const { seen, analyze } = fakeCore();
    const r = await createRestHandler(analyze)(restEvent(undefined));
    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.body).error.code).toBe("unauthorized");
    expect(seen).toHaveLength(0);
  });

  it("console client: tenant from the authorizer's (flattened) cognito:groups claim", async () => {
    const { seen, analyze } = fakeCore();
    const h = createRestHandler(analyze, opts);
    const r = await h(
      restEvent({ client_id: "console-client", "cognito:groups": "[tenant-globex-pay]", scope: "openid risk-monitor/analyze" }, '{"tenant_id":"acme-bank"}'),
    );
    expect(r.statusCode).toBe(200);
    expect(seen[0]).toMatchObject({ clientId: "console-client", userTenantId: "globex-pay" });
  });

  it("machine client: no userTenantId, even with options set", async () => {
    const { seen, analyze } = fakeCore();
    await createRestHandler(analyze, opts)(restEvent({ client_id: "client-acme" }));
    expect(seen[0]!.clientId).toBe("client-acme");
    expect(seen[0]!.userTenantId).toBeUndefined();
  });

  it("console client: 403 with zero or several tenant groups, core not called", async () => {
    const { seen, analyze } = fakeCore();
    const h = createRestHandler(analyze, opts);
    const none = await h(restEvent({ client_id: "console-client" }));
    const many = await h(restEvent({ client_id: "console-client", "cognito:groups": "tenant-acme-bank,tenant-globex-pay" }));
    for (const r of [none, many]) {
      expect(r.statusCode).toBe(403);
      expect(JSON.parse(r.body).error.code).toBe("forbidden");
    }
    expect(seen).toHaveLength(0);
  });

  it("CORS: echoes only the configured console origin, on success and on errors", async () => {
    const { analyze } = fakeCore();
    const h = createRestHandler(analyze, opts);
    const ok = await h(restEvent({ client_id: "client-acme" }, undefined, false, { Origin: "https://console.example" }));
    expect(ok.headers?.["access-control-allow-origin"]).toBe("https://console.example");
    expect(ok.headers?.vary).toBe("origin");
    const denied = await h(restEvent({ client_id: "console-client" }, undefined, false, { origin: "https://console.example" }));
    expect(denied.statusCode).toBe(403);
    expect(denied.headers?.["access-control-allow-origin"]).toBe("https://console.example");
    const evil = await h(restEvent({ client_id: "client-acme" }, undefined, false, { origin: "https://evil.example" }));
    expect(evil.headers?.["access-control-allow-origin"]).toBeUndefined();
    const none = await createRestHandler(analyze)(restEvent({ client_id: "client-acme" }, undefined, false, { origin: "https://console.example" }));
    expect(none.headers?.["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("function-url.ts (JWT verified in code)", () => {
  const urlEvent = (over: Partial<{ method: string; path: string; auth: string; body: string }> = {}) =>
    ({
      rawPath: over.path ?? "/v1/analyze",
      headers: over.auth === undefined ? { authorization: "Bearer good.jwt.token" } : over.auth ? { Authorization: over.auth } : {},
      body: over.body ?? '{"transactions":[]}',
      isBase64Encoded: false,
      requestContext: { requestId: "furl-req-1", http: { method: over.method ?? "POST" } },
    }) as unknown as LambdaFunctionURLEvent;

  const verifier = {
    verify: vi.fn(async (token: string) => {
      if (token === "good.jwt.token") return { client_id: "client-globex", token_use: "access" };
      throw new Error("bad token");
    }),
  };

  it("verifies the token and maps client_id", async () => {
    const { seen, analyze } = fakeCore();
    const r = await createFunctionUrlHandler(() => verifier, analyze)(urlEvent());
    expect(r).toMatchObject({ statusCode: 200 });
    expect(verifier.verify).toHaveBeenCalledWith("good.jwt.token");
    expect(seen[0]).toMatchObject({ clientId: "client-globex", requestId: "furl-req-1" });
  });

  it("401 for missing or invalid tokens", async () => {
    const { seen, analyze } = fakeCore();
    const h = createFunctionUrlHandler(() => verifier, analyze);
    expect(await h(urlEvent({ auth: "" }))).toMatchObject({ statusCode: 401 });
    expect(await h(urlEvent({ auth: "Bearer forged" }))).toMatchObject({ statusCode: 401 });
    expect(await h(urlEvent({ auth: "Basic abc" }))).toMatchObject({ statusCode: 401 });
    expect(seen).toHaveLength(0);
  });

  it("401 when the verified token has no client_id", async () => {
    const { analyze } = fakeCore();
    const h = createFunctionUrlHandler(() => ({ verify: async () => ({}) }), analyze);
    expect(await h(urlEvent())).toMatchObject({ statusCode: 401 });
  });

  it("console tokens: tenant from the verified cognito:groups array; 403 without a tenant group", async () => {
    const { seen, analyze } = fakeCore();
    const userVerifier = {
      verify: async (token: string) =>
        token === "user.jwt.token"
          ? { client_id: "console-client", "cognito:groups": ["tenant-acme-bank"] }
          : { client_id: "console-client", "cognito:groups": ["admins"] },
    };
    const h = createFunctionUrlHandler(() => userVerifier, analyze, new Set(["console-client"]));
    expect(await h(urlEvent({ auth: "Bearer user.jwt.token" }))).toMatchObject({ statusCode: 200 });
    expect(seen[0]).toMatchObject({ clientId: "console-client", userTenantId: "acme-bank" });
    expect(await h(urlEvent({ auth: "Bearer nogroup.jwt.token" }))).toMatchObject({ statusCode: 403 });
    expect(seen).toHaveLength(1);
  });

  it("routes only POST /v1/analyze", async () => {
    const { analyze } = fakeCore();
    const h = createFunctionUrlHandler(() => verifier, analyze);
    expect(await h(urlEvent({ path: "/other" }))).toMatchObject({ statusCode: 404 });
    expect(await h(urlEvent({ method: "GET" }))).toMatchObject({ statusCode: 405 });
  });

  it("verifierFromEnv requires pool id and client ids", () => {
    expect(() => verifierFromEnv({})).toThrow();
    expect(() =>
      verifierFromEnv({ COGNITO_USER_POOL_ID: "eu-west-2_abcdefghi", COGNITO_CLIENT_IDS: "a, b" }),
    ).not.toThrow();
  });
});

describe("local-gateway.ts", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  const start = async () => {
    const core = fakeCore();
    server = createGateway({ tokens: DEFAULT_LOCAL_TOKENS, analyze: core.analyze });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { base, core };
  };

  it("maps dev tokens to client ids", async () => {
    const { base, core } = await start();
    const r = await fetch(`${base}/v1/analyze`, {
      method: "POST",
      headers: { authorization: "Bearer dev-token-globex", "x-request-id": "local-1" },
      body: '{"transactions":[]}',
    });
    expect(r.status).toBe(200);
    expect(core.seen[0]).toMatchObject({ clientId: "local-globex-client", requestId: "local-1" });
  });

  it("401 for a bad or missing token", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/v1/analyze`, { method: "POST", body: "{}" })).status).toBe(401);
    expect(
      (await fetch(`${base}/v1/analyze`, { method: "POST", body: "{}", headers: { authorization: "Bearer nope" } })).status,
    ).toBe(401);
  });

  it("413 for an oversized body", async () => {
    const { base } = await start();
    const r = await fetch(`${base}/v1/analyze`, {
      method: "POST",
      headers: { authorization: "Bearer dev-token-acme" },
      body: "x".repeat(300 * 1024),
    });
    expect(r.status).toBe(413);
  });

  it("healthz, CORS preflight for the console, 404", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const pre = await fetch(`${base}/v1/analyze`, { method: "OPTIONS", headers: { origin: "http://localhost:5173" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const evil = await fetch(`${base}/v1/analyze`, { method: "OPTIONS", headers: { origin: "http://evil.example" } });
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it("parseLocalTokens", () => {
    expect(parseLocalTokens(undefined)).toEqual(DEFAULT_LOCAL_TOKENS);
    expect(parseLocalTokens('{"t":"c"}')).toEqual({ t: "c" });
    expect(() => parseLocalTokens("[1]")).toThrow();
  });
});
