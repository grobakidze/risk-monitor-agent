import { describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { eventId, type RiskDetectedEvent } from "@risk-monitor/contracts";
import { handleWebhookRequest, type KeyResolver, type WebhookRequest } from "./core.js";
import { MemoryReceiverStore } from "./store.js";
import { secretsKeyResolver } from "./lambda.js";

const evt = (tenant = "acme-bank"): RiskDetectedEvent => ({
  event_id: eventId("run_1", "t-1"),
  tenant_id: tenant,
  run_id: "run_1",
  prompt_version: { screen: "1.0.0", review: "1.0.0" },
  occurred_at: "2026-12-21T10:00:00Z",
  finding: {
    transaction_id: "t-1", customer_id: "cust-a1", risk_level: "high", decided_by: "review",
    review_status: "complete", reasons: ["x"], signals: ["watchlist_merchant"], blocked_input: false,
  },
  transaction: {
    transaction_id: "t-1", customer_id: "cust-a1", amount: 500, currency: "GBP",
    merchant: "CryptoNova", timestamp: "2026-12-21T09:59:00Z",
  },
});
const keys: Record<string, string> = { "acme-bank": "key-acme-000000000000", "globex-pay": "key-globex-0000000000" };
const keyFor: KeyResolver = async (t) => keys[t];
const call = (store: MemoryReceiverStore, r: Partial<WebhookRequest>) =>
  handleWebhookRequest(
    {
      method: r.method ?? "POST",
      path: r.path ?? "/webhook/acme-bank",
      query: r.query ?? new URLSearchParams(),
      headers: r.headers ?? {},
      body: r.body ?? JSON.stringify(evt()),
    },
    store, () => {}, () => new Date(), keyFor,
  );

describe("deployed receiver requires the tenant's x-api-key", () => {
  it("rejects delivery without a key, with a wrong key, and with another tenant's key", async () => {
    const store = new MemoryReceiverStore();
    expect((await call(store, {})).statusCode).toBe(401);
    expect((await call(store, { headers: { "x-api-key": "nope" } })).statusCode).toBe(401);
    expect((await call(store, { headers: { "x-api-key": keys["globex-pay"]! } })).statusCode).toBe(401);
    expect(await store.list("acme-bank")).toHaveLength(0);
  });

  it("accepts delivery with the right key", async () => {
    const store = new MemoryReceiverStore();
    expect((await call(store, { headers: { "X-Api-Key": keys["acme-bank"]! } })).statusCode).toBe(200);
    expect(await store.list("acme-bank")).toHaveLength(1);
  });

  it("protects reads per tenant and disables reset", async () => {
    const store = new MemoryReceiverStore();
    await call(store, { headers: { "x-api-key": keys["acme-bank"]! } });
    const read = (key?: string) =>
      call(store, { method: "GET", path: "/received", query: new URLSearchParams({ tenant_id: "acme-bank" }), headers: key ? { "x-api-key": key } : {} });
    expect((await read()).statusCode).toBe(401);
    expect((await read(keys["globex-pay"])).statusCode).toBe(401);
    expect(JSON.parse((await read(keys["acme-bank"])).body).count).toBe(1);
    expect((await call(store, { method: "DELETE", path: "/received" })).statusCode).toBe(405);
  });

  it("unknown tenants are rejected like wrong keys", async () => {
    const store = new MemoryReceiverStore();
    expect((await call(store, { path: "/webhook/unknown-co", headers: { "x-api-key": "x" } })).statusCode).toBe(401);
  });
});

describe("secretsKeyResolver", () => {
  it("reads each tenant's secret once and caches it", async () => {
    const sm = mockClient(SecretsManagerClient);
    sm.on(GetSecretValueCommand, { SecretId: "arn:acme" }).resolves({ SecretString: "k1" });
    const resolve = secretsKeyResolver({ "acme-bank": "arn:acme" }, new SecretsManagerClient({}));
    expect(await resolve("acme-bank")).toBe("k1");
    expect(await resolve("acme-bank")).toBe("k1");
    expect(await resolve("globex-pay")).toBeUndefined();
    expect(sm.commandCalls(GetSecretValueCommand)).toHaveLength(1);
  });
});
