import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { LambdaFunctionURLEvent } from "aws-lambda";
import { eventId, type RiskDetectedEvent } from "@risk-monitor/contracts";
import { handleWebhookRequest, type WebhookRequest } from "./core.js";
import { DynamoReceiverStore, MemoryReceiverStore } from "./store.js";
import { createHandler } from "./lambda.js";
import { createMockWebhookServer } from "./local-server.js";

const event = (tenant = "acme-bank", txnId = "t-1", runId = "run_1"): RiskDetectedEvent => ({
  event_id: eventId(runId, txnId),
  tenant_id: tenant,
  run_id: runId,
  prompt_version: { screen: "1.0.0", review: "1.0.0" },
  occurred_at: "2026-12-21T10:00:00Z",
  finding: {
    transaction_id: txnId,
    customer_id: "cust-a1",
    risk_level: "high",
    decided_by: "review",
    review_status: "complete",
    reasons: ["watchlist merchant"],
    signals: ["watchlist_merchant"],
    blocked_input: false,
  },
  transaction: {
    transaction_id: txnId,
    customer_id: "cust-a1",
    amount: 500,
    currency: "GBP",
    merchant: "CryptoNova",
    timestamp: "2026-12-21T09:59:00Z",
  },
});

const req = (over: Partial<WebhookRequest> & { json?: unknown }): WebhookRequest => ({
  method: over.method ?? "POST",
  path: over.path ?? "/webhook/acme-bank",
  query: over.query ?? new URLSearchParams(),
  headers: over.headers ?? {},
  body: over.body ?? JSON.stringify(over.json ?? event()),
});
const quiet = () => {};
const body = (r: { body: string }) => JSON.parse(r.body);

describe("handleWebhookRequest", () => {
  it("stores a valid event, records header presence but not the key value", async () => {
    const store = new MemoryReceiverStore();
    const r = await handleWebhookRequest(
      req({ headers: { "X-Api-Key": "s3cr3t", "Idempotency-Key": "idem-1" } }),
      store,
      quiet,
    );
    expect(r.statusCode).toBe(200);
    expect(body(r).status).toBe("received");
    const [rec] = await store.list("acme-bank");
    expect(rec).toMatchObject({ api_key_present: true, idempotency_key: "idem-1", tenant_matches: true });
    expect(JSON.stringify(rec)).not.toContain("s3cr3t");
  });

  it("dedupes on event_id (2xx on replay)", async () => {
    const store = new MemoryReceiverStore();
    await handleWebhookRequest(req({}), store, quiet);
    const again = await handleWebhookRequest(req({}), store, quiet);
    expect(again.statusCode).toBe(200);
    expect(body(again).status).toBe("duplicate");
    await handleWebhookRequest(req({ json: event("acme-bank", "t-2") }), store, quiet);
    expect(await store.list("acme-bank")).toHaveLength(2);
  });

  it("400 on invalid JSON, invalid events and bad tenant paths", async () => {
    const store = new MemoryReceiverStore();
    expect((await handleWebhookRequest(req({ body: "{" }), store, quiet)).statusCode).toBe(400);
    expect((await handleWebhookRequest(req({ json: { event_id: "x" } }), store, quiet)).statusCode).toBe(400);
    expect((await handleWebhookRequest(req({ path: "/webhook/ACME!" }), store, quiet)).statusCode).toBe(400);
    expect(await store.list("acme-bank")).toHaveLength(0);
  });

  it("accepts a full EventBridge envelope", async () => {
    const store = new MemoryReceiverStore();
    const r = await handleWebhookRequest(req({ json: { "detail-type": "RiskDetected", source: "risk-monitor", detail: event() } }), store, quiet);
    expect(r.statusCode).toBe(200);
  });

  it("keeps tenants separate and flags cross-tenant deliveries", async () => {
    const store = new MemoryReceiverStore();
    await handleWebhookRequest(req({}), store, quiet);
    await handleWebhookRequest(req({ path: "/webhook/globex-pay", json: event("globex-pay", "t-9") }), store, quiet);
    // same event_id under another tenant path is a different record (and a mismatch)
    await handleWebhookRequest(req({ path: "/webhook/globex-pay" }), store, quiet);

    const list = async (t: string) =>
      body(await handleWebhookRequest(req({ method: "GET", path: "/received", query: new URLSearchParams({ tenant_id: t }) }), store, quiet));
    const acme = await list("acme-bank");
    const globex = await list("globex-pay");
    expect(acme.count).toBe(1);
    expect(globex.count).toBe(2);
    expect(globex.events.filter((e: { tenant_matches: boolean }) => !e.tenant_matches)).toHaveLength(1);
  });

  it("GET /received requires tenant_id; DELETE resets; unknown routes 404", async () => {
    const store = new MemoryReceiverStore();
    await handleWebhookRequest(req({}), store, quiet);
    expect((await handleWebhookRequest(req({ method: "GET", path: "/received" }), store, quiet)).statusCode).toBe(400);
    expect((await handleWebhookRequest(req({ method: "DELETE", path: "/received" }), store, quiet)).statusCode).toBe(200);
    expect(await store.list("acme-bank")).toHaveLength(0);
    expect((await handleWebhookRequest(req({ method: "GET", path: "/nope" }), store, quiet)).statusCode).toBe(404);
    expect((await handleWebhookRequest(req({ method: "GET" }), store, quiet)).statusCode).toBe(405);
  });
});

describe("DynamoReceiverStore + Lambda handler", () => {
  it("conditional put, duplicate on ConditionalCheckFailed, query by tenant pk", async () => {
    const mock = mockClient(DynamoDBDocumentClient);
    mock
      .on(PutCommand)
      .resolvesOnce({})
      .rejectsOnce(new ConditionalCheckFailedException({ message: "exists", $metadata: {} }));
    mock.on(QueryCommand).resolves({ Items: [{ pk: "TENANT#acme-bank", sk: "EVT#x", tenant_id: "acme-bank", event_id: "x" }] });
    const store = new DynamoReceiverStore(DynamoDBDocumentClient.from(new DynamoDBClient({ region: "eu-west-2" })), "received");
    const handler = createHandler(() => store);

    const ev = (method: string, path: string, b?: string, qs = "") =>
      ({
        rawPath: path,
        rawQueryString: qs,
        headers: { "x-api-key": "k" },
        body: b ? Buffer.from(b).toString("base64") : undefined,
        isBase64Encoded: true,
        requestContext: { http: { method } },
      }) as unknown as LambdaFunctionURLEvent;

    const first = await handler(ev("POST", "/webhook/acme-bank", JSON.stringify(event())));
    const second = await handler(ev("POST", "/webhook/acme-bank", JSON.stringify(event())));
    expect(JSON.parse((first as { body: string }).body).status).toBe("received");
    expect(JSON.parse((second as { body: string }).body).status).toBe("duplicate");

    const put = mock.commandCalls(PutCommand)[0]!.args[0].input;
    expect(put).toMatchObject({
      TableName: "received",
      ConditionExpression: "attribute_not_exists(pk)",
      Item: { pk: "TENANT#acme-bank", sk: `EVT#${event().event_id}`, api_key_present: true },
    });

    const listed = await handler(ev("GET", "/received", undefined, "tenant_id=acme-bank"));
    expect(JSON.parse((listed as { body: string }).body).events[0]).toEqual({ tenant_id: "acme-bank", event_id: "x" });
    expect(mock.commandCalls(QueryCommand)[0]!.args[0].input.ExpressionAttributeValues).toEqual({
      ":pk": "TENANT#acme-bank",
      ":evt": "EVT#",
    });
    // DynamoDB store does not support reset
    expect((await handler(ev("DELETE", "/received")) as { statusCode: number }).statusCode).toBe(405);
    mock.restore();
  });
});

describe("local server", () => {
  it("serves the same routes over HTTP", async () => {
    const server = createMockWebhookServer(new MemoryReceiverStore(), quiet);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const post = await fetch(`${base}/webhook/globex-pay`, { method: "POST", body: JSON.stringify(event("globex-pay")) });
      expect(post.status).toBe(200);
      const got = (await (await fetch(`${base}/received?tenant_id=globex-pay`)).json()) as { count: number };
      expect(got.count).toBe(1);
      expect(((await (await fetch(`${base}/received?tenant_id=acme-bank`)).json()) as { count: number }).count).toBe(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
