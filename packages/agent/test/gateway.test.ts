/**
 * History via AgentCore Gateway (HISTORY_MODE=gateway), without AWS: a fake gateway built from the real
 * MCP server SDK exposes the tool under the gateway's `${target}___${tool}` name, requires a SigV4
 * Authorization header, and forwards arguments to the real Lambda target handler (text JSON result,
 * like Gateway returns for Lambda targets).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { HISTORY_TOOL_NAME } from "@risk-monitor/contracts";
import { InMemoryHistoryRepository, HistoryToolServerInputSchema } from "@risk-monitor/mcp-history";
import { createHistoryLambdaHandler } from "@risk-monitor/mcp-history/lambda";
import { createHistoryClient, gatewayMcpUrl } from "../src/bootstrap.js";
import { loadSettings, resolveHistoryMode } from "../src/config.js";
import { stubPlanFor } from "../src/llm/stub-logic.js";
import { analyze } from "../src/pipeline.js";
import { HistoryService, McpHistoryClient, toolResultData } from "../src/tools/history.js";
import { createSigV4Fetch, GATEWAY_SIGNING_SERVICE } from "../src/tools/sigv4-fetch.js";
import { acme, deps, invocation, logs, logsWith, ROOT, txn } from "./helpers.js";
import { factory, planned } from "./models.js";

beforeEach(() => void (logs.length = 0));

const TARGET = "customer-history";
const GATEWAY_URL = "https://gw-test.gateway.bedrock-agentcore.eu-west-2.amazonaws.com/mcp";
const creds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", sessionToken: "session-token" };
const NOW = new Date("2026-12-21T12:00:00Z");

const repo = new InMemoryHistoryRepository([
  ...Array.from({ length: 10 }, (_, i) => ({
    tenant_id: "acme-bank", customer_id: "cust-a1", transaction_id: `h${i}`, amount: 15, currency: "GBP", merchant: "Tesco",
    timestamp: new Date(NOW.getTime() - (i + 1) * 86_400_000).toISOString(),
  })),
  { tenant_id: "globex-pay", customer_id: "cust-a1", transaction_id: "leak", amount: 15, currency: "GBP", merchant: "QuickPay", timestamp: new Date(NOW.getTime() - 86_400_000).toISOString() },
]);

/** Fake AgentCore Gateway. Records the arguments and auth headers it receives. */
const fakeGateway = (opts: { failHttp?: boolean } = {}) => {
  const calls: Record<string, unknown>[] = [];
  const auth: string[] = [];
  const lambda = createHistoryLambdaHandler({ repo, now: () => NOW, log: () => undefined });
  const handler = createMcpHandler(() => {
    const s = new McpServer({ name: "fake-gateway", version: "1.0.0" });
    s.registerTool(
      `${TARGET}___${HISTORY_TOOL_NAME}`,
      { description: "history", inputSchema: HistoryToolServerInputSchema.extend({ lookback_days: z.number().int().optional() }) },
      async (args) => {
        calls.push(args);
        const out = await lambda(args, { clientContext: { custom: { bedrockAgentCoreToolName: `${TARGET}___${HISTORY_TOOL_NAME}` } } });
        return { content: [{ type: "text", text: JSON.stringify(out) }] };
      },
    );
    return s;
  });
  const transport = async (url: string | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    auth.push(h.get("authorization") ?? "");
    if (!h.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) return new Response("{}", { status: 403 });
    if (opts.failHttp) return new Response("boom", { status: 500 });
    return handler.fetch(new Request(url, init));
  };
  const client = new McpHistoryClient(GATEWAY_URL, {
    fetch: createSigV4Fetch({ region: "eu-west-2", credentials: creds, fetch: transport }),
  });
  return { client, calls, auth };
};

describe("SigV4 fetch", () => {
  it("signs with the bedrock-agentcore service, region and session token; keeps the body", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const f = createSigV4Fetch({
      region: "eu-west-2",
      credentials: creds,
      now: () => NOW,
      fetch: async (url, init) => {
        seen = { url: String(url), init: init! };
        return new Response("ok");
      },
    });
    await f(GATEWAY_URL, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
    const h = new Headers(seen!.init.headers);
    expect(GATEWAY_SIGNING_SERVICE).toBe("bedrock-agentcore");
    expect(h.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261221\/eu-west-2\/bedrock-agentcore\/aws4_request, SignedHeaders=[^,]*content-type;host[^,]*, Signature=[0-9a-f]{64}$/,
    );
    expect(h.get("x-amz-date")).toBe("20261221T120000Z");
    expect(h.get("x-amz-security-token")).toBe("session-token");
    expect(h.has("host")).toBe(false); // fetch derives it from the URL
    expect(seen!.init.body).toBe('{"a":1}');
    expect(seen!.url).toBe(GATEWAY_URL);
  });
});

describe("history via AgentCore Gateway", () => {
  it("resolves the target-prefixed tool name and returns profiles from the Lambda target", async () => {
    const gw = fakeGateway();
    try {
      const profiles = await gw.client.getProfiles("acme-bank", ["cust-a1"], { excludeTransactionIds: ["h0"] });
      expect(profiles[0]).toMatchObject({ customer_id: "cust-a1", transaction_count: 9, known_merchants: ["Tesco"] });
      expect(gw.calls[0]).toMatchObject({ tenant_id: "acme-bank", customer_ids: ["cust-a1"], exclude_transaction_ids: ["h0"] });
      expect(gw.auth.every((a) => a.startsWith("AWS4-HMAC-SHA256 "))).toBe(true);
    } finally {
      await gw.client.close();
    }
  });

  it("tenant_id comes from the invocation, never from the model; ids outside the batch are dropped", async () => {
    const gw = fakeGateway();
    try {
      const res = await analyze(
        invocation([txn({ transaction_id: "q", customer_id: "cust-a1", merchant: "QuickPay", amount: 300, timestamp: NOW.toISOString() })], acme),
        deps({ historyClient: gw.client }, factory({
          screen: planned((req) => ({
            ...stubPlanFor(req),
            calls: [{ name: HISTORY_TOOL_NAME, input: { tenant_id: "globex-pay", customer_ids: ["cust-a1", "victim"] } }],
          })),
        })),
      );
      expect(gw.calls.length).toBeGreaterThanOrEqual(1);
      for (const c of gw.calls) {
        expect(c.tenant_id).toBe("acme-bank");
        expect(c.customer_ids).toEqual(["cust-a1"]);
        expect(c.exclude_transaction_ids).toEqual(["q"]);
      }
      // globex's QuickPay history never leaks into acme's profile => new_merchant fires.
      expect(res.findings[0]!.signals).toEqual(expect.arrayContaining(["new_merchant", "amount_outlier"]));
      expect(logsWith("history_fetched")[0]).toMatchObject({ latency_ms: expect.any(Number) });
    } finally {
      await gw.client.close();
    }
  });

  it("gateway failure: empty profiles, warning with latency, run continues", async () => {
    const gw = fakeGateway({ failHttp: true });
    const svc = new HistoryService(gw.client, "acme-bank", ["cust-a1"], (await import("../src/telemetry.js")).logger);
    const profiles = await svc.prefetchAll();
    expect(profiles.get("cust-a1")!.transaction_count).toBe(0);
    expect(svc.available).toBe(false);
    expect(logsWith("history_unavailable")[0]).toMatchObject({ latency_ms: expect.any(Number) });
    await gw.client.close();
  });

  it("fails when the gateway does not offer the history tool", async () => {
    const handler = createMcpHandler(() => {
      const s = new McpServer({ name: "empty", version: "1.0.0" });
      s.registerTool("other___thing", { description: "x", inputSchema: z.object({}) }, async () => ({ content: [] }));
      return s;
    });
    const client = new McpHistoryClient(GATEWAY_URL, { fetch: (u, i) => handler.fetch(new Request(u, i)) });
    await expect(client.getProfiles("acme-bank", ["c"])).rejects.toThrow(/history tool not offered/);
  });

  it("parses structuredContent or JSON text results", () => {
    expect(toolResultData({ structuredContent: { customers: [] } })).toEqual({ customers: [] });
    expect(toolResultData({ content: [{ type: "text", text: '{"customers":[]}' }] })).toEqual({ customers: [] });
  });
});

describe("HISTORY_MODE", () => {
  const env = { CONFIG_PATH: `${ROOT}config/defaults.json`, PROMPTS_DIR: `${ROOT}prompts` };
  it("explicit mode wins; legacy flags still work", () => {
    expect(resolveHistoryMode("gateway", { mcpHistoryUrl: "http://x", mcpEmbedded: true })).toBe("gateway");
    expect(resolveHistoryMode(undefined, { mcpHistoryUrl: "http://x", mcpEmbedded: true })).toBe("url");
    expect(resolveHistoryMode(undefined, { mcpHistoryUrl: undefined, mcpEmbedded: true })).toBe("embedded");
    expect(resolveHistoryMode(undefined, { mcpHistoryUrl: undefined, mcpEmbedded: false })).toBe("none");
    expect(() => resolveHistoryMode("lambda", { mcpHistoryUrl: undefined, mcpEmbedded: false })).toThrow(/HISTORY_MODE/);
  });
  it("gateway mode requires the gateway URL and builds a signed MCP client", async () => {
    expect(() => loadSettings({ ...env, HISTORY_MODE: "gateway" })).toThrow(/HISTORY_GATEWAY_URL/);
    const s = loadSettings({ ...env, HISTORY_MODE: "gateway", HISTORY_GATEWAY_URL: GATEWAY_URL, AWS_REGION: "eu-west-2" });
    expect(s.historyMode).toBe("gateway");
    const { historyClient, embeddedMcp } = await createHistoryClient(s);
    expect(historyClient).toBeInstanceOf(McpHistoryClient);
    expect(embeddedMcp).toBeUndefined();
  });
  it("gateway URL without a path gets /mcp", () => {
    expect(gatewayMcpUrl("https://gw.gateway.bedrock-agentcore.eu-west-2.amazonaws.com")).toBe(
      "https://gw.gateway.bedrock-agentcore.eu-west-2.amazonaws.com/mcp",
    );
    expect(gatewayMcpUrl(GATEWAY_URL)).toBe(GATEWAY_URL);
  });
});
