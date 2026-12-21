import { describe, expect, it, vi } from "vitest";
import { ErrorBodySchema, MAX_BATCH, type AgentInvocation } from "@risk-monitor/contracts";
import defaults from "../../../config/defaults.json" with { type: "json" };
import { createAnalyzeHandler, DEFAULT_REQUEST_BUDGET_MS, MAX_BODY_BYTES } from "./core.js";
import { AgentError, AgentTimeoutError } from "./errors.js";
import type { AgentInvoker } from "./invokers.js";
import { silentLogger, type Logger } from "./log.js";
import { StaticTenantStore } from "./tenants.js";
import { acme, globex, okResponse, txn } from "../test/fixtures.js";

const NOW = Date.parse("2026-12-21T12:00:00Z");

const setup = (impl?: (inv: AgentInvocation) => Promise<unknown>, logger: Logger = silentLogger) => {
  const calls: AgentInvocation[] = [];
  const invoker: AgentInvoker = {
    invoke: vi.fn(async (inv: AgentInvocation) => {
      calls.push(inv);
      return impl ? impl(inv) : okResponse(inv);
    }),
  };
  const handle = createAnalyzeHandler({
    tenants: new StaticTenantStore([acme, globex]),
    invoker,
    logger,
    runId: () => "run_test_0000000001",
  });
  const call = (body: unknown, clientId = "client-acme") =>
    handle({
      clientId,
      rawBody: typeof body === "string" ? body : JSON.stringify(body),
      requestId: "req-1",
      now: NOW,
    });
  /** A console user: shared console client id, tenant from the verified group claim. */
  const callAsUser = (body: unknown, userTenantId: string, clientId = "console-client") =>
    handle({ clientId, userTenantId, rawBody: JSON.stringify(body), requestId: "req-1", now: NOW });
  return { call, callAsUser, calls, invoker };
};

const errorOf = (r: { body: string }) => ErrorBodySchema.parse(JSON.parse(r.body)).error;

describe("handleAnalyze", () => {
  it("200: valid request, builds the invocation from the tenant profile", async () => {
    const { call, calls } = setup();
    const r = await call({ transactions: [txn("t-1"), txn("t-2")] });
    expect(r.statusCode).toBe(200);
    expect(r.headers["x-request-id"]).toBe("req-1");
    expect(JSON.parse(r.body).tenant_id).toBe("acme-bank");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      run_id: "run_test_0000000001",
      tenant: { tenant_id: "acme-bank", channel: "stable", notify_threshold: "high", merchant_watchlist: ["crypto"] },
      deadline_epoch_ms: NOW + DEFAULT_REQUEST_BUDGET_MS,
    });
    expect(calls[0]!.transactions[0]!.currency).toBe("GBP");
  });

  it("ignores a body-supplied tenant_id (top level and per transaction)", async () => {
    const { call, calls } = setup();
    const r = await call(
      { tenant_id: "globex-pay", tenant: { tenant_id: "globex-pay" }, transactions: [txn("t-1", { tenant_id: "globex-pay" })] },
      "client-acme",
    );
    expect(r.statusCode).toBe(200);
    expect(calls[0]!.tenant.tenant_id).toBe("acme-bank");
    expect(calls[0]!.tenant.channel).toBe("stable");
    expect(JSON.stringify(calls[0]!.transactions)).not.toContain("globex");
    expect(calls[0]!.transactions[0]).not.toHaveProperty("tenant_id");
  });

  it("routes the other tenant by its own client id (channel canary)", async () => {
    const { call, calls } = setup();
    await call({ transactions: [txn()] }, "client-globex");
    expect(calls[0]!.tenant).toMatchObject({ tenant_id: "globex-pay", channel: "canary" });
  });

  it("console user: tenant from the group-derived tenant id, not from the (shared) client id", async () => {
    const { callAsUser, calls } = setup();
    const r = await callAsUser({ transactions: [txn()] }, "globex-pay");
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).tenant_id).toBe("globex-pay");
    expect(calls[0]!.tenant).toMatchObject({ tenant_id: "globex-pay", channel: "canary" });
  });

  it("console user: a body-supplied tenant never wins over the token's tenant", async () => {
    const { callAsUser, calls } = setup();
    await callAsUser({ tenant_id: "acme-bank", transactions: [txn("t-1", { tenant_id: "acme-bank" })] }, "globex-pay");
    expect(calls[0]!.tenant.tenant_id).toBe("globex-pay");
  });

  it("console user: the client id is ignored for mapping even if it is a machine client's id", async () => {
    const { callAsUser, calls } = setup();
    await callAsUser({ transactions: [txn()] }, "globex-pay", "client-acme");
    expect(calls[0]!.tenant.tenant_id).toBe("globex-pay");
  });

  it("console user: 403 when the group names no known tenant", async () => {
    const { callAsUser, invoker } = setup();
    const r = await callAsUser({ transactions: [txn()] }, "initech");
    expect(r.statusCode).toBe(403);
    expect(errorOf(r)).toMatchObject({ code: "forbidden", message: "user's tenant group does not match a tenant" });
    expect(invoker.invoke).not.toHaveBeenCalled();
  });

  it("413 payload_too_large over 256 KB", async () => {
    const { call, invoker } = setup();
    const r = await call("x".repeat(MAX_BODY_BYTES + 1));
    expect(r.statusCode).toBe(413);
    expect(errorOf(r)).toMatchObject({ code: "payload_too_large", request_id: "req-1" });
    expect(invoker.invoke).not.toHaveBeenCalled();
  });

  it("403 forbidden for an unknown client", async () => {
    const { call } = setup();
    const r = await call({ transactions: [txn()] }, "client-unknown");
    expect(r.statusCode).toBe(403);
    expect(errorOf(r).code).toBe("forbidden");
  });

  it("400 validation_error for invalid JSON", async () => {
    const { call } = setup();
    const r = await call("{not json");
    expect(r.statusCode).toBe(400);
    expect(errorOf(r).code).toBe("validation_error");
  });

  it("413 batch_too_large before full validation", async () => {
    const { call } = setup();
    // Items are deliberately invalid: the batch error must win.
    const r = await call({ transactions: Array.from({ length: MAX_BATCH + 1 }, () => ({})) });
    expect(r.statusCode).toBe(413);
    expect(errorOf(r)).toMatchObject({ code: "batch_too_large", details: { max_batch: MAX_BATCH, received: 26 } });
  });

  it("422 validation_error with details, without echoing values", async () => {
    const { call } = setup();
    const r = await call({ transactions: [txn("t-1", { amount: -5, merchant: "SECRET-MERCHANT" })] });
    expect(r.statusCode).toBe(422);
    const e = errorOf(r);
    expect(e.code).toBe("validation_error");
    expect(e.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: "transactions.0.amount" })]));
    expect(r.body).not.toContain("SECRET-MERCHANT");
  });

  it("422 for an empty batch and duplicate ids", async () => {
    const { call } = setup();
    expect((await call({ transactions: [] })).statusCode).toBe(422);
    expect((await call({ transactions: [txn("a"), txn("a")] })).statusCode).toBe(422);
    expect((await call({})).statusCode).toBe(422);
  });

  it("504 timeout when the agent times out", async () => {
    const { call } = setup(async () => {
      throw new AgentTimeoutError("slow");
    });
    const r = await call({ transactions: [txn()] });
    expect(r.statusCode).toBe(504);
    expect(errorOf(r)).toMatchObject({ code: "timeout", request_id: "req-1" });
  });

  it("502 agent_error when the agent fails", async () => {
    const { call } = setup(async () => {
      throw new AgentError("boom", 500);
    });
    const r = await call({ transactions: [txn()] });
    expect(r.statusCode).toBe(502);
    expect(errorOf(r).code).toBe("agent_error");
  });

  it("502 agent_error when the agent response breaks the contract", async () => {
    const { call } = setup(async () => ({ hello: "world" }));
    expect((await call({ transactions: [txn()] })).statusCode).toBe(502);
  });

  it("502 agent_error when the agent answers for another tenant", async () => {
    const { call } = setup(async (inv) => ({ ...okResponse(inv), tenant_id: "globex-pay" }));
    expect((await call({ transactions: [txn()] })).statusCode).toBe(502);
  });

  it("429 rate_limited when AgentCore throttles", async () => {
    const { call } = setup(async () => {
      throw new AgentError("throttled", 429, "ThrottlingException");
    });
    const r = await call({ transactions: [txn()] });
    expect(r.statusCode).toBe(429);
    expect(errorOf(r).code).toBe("rate_limited");
  });

  it("500 internal on unexpected errors", async () => {
    const { call } = setup(async () => {
      throw new TypeError("bug");
    });
    const r = await call({ transactions: [txn()] });
    expect(r.statusCode).toBe(500);
    expect(errorOf(r)).toMatchObject({ code: "internal", message: "internal error" });
  });

  it("logs request id and tenant id, never customer ids or merchants", async () => {
    const lines: string[] = [];
    const logger: Logger = { log: (level, msg, f) => lines.push(JSON.stringify({ level, msg, ...f })) };
    const { call } = setup(undefined, logger);
    await call({ transactions: [txn("t-1", { customer_id: "cust-SECRET", merchant: "Merchant-SECRET" })] });
    const out = lines.join("\n");
    expect(out).toContain('"request_id":"req-1"');
    expect(out).toContain('"tenant_id":"acme-bank"');
    expect(out).not.toContain("SECRET");
  });

  it("default budget mirrors config/defaults.json", () => {
    expect(DEFAULT_REQUEST_BUDGET_MS).toBe(defaults.limits.request_budget_ms);
  });
});
