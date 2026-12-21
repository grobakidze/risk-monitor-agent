import { describe, expect, it, vi } from "vitest";
import { ErrorBodySchema, type AgentInvocation } from "@risk-monitor/contracts";
import { createAnalyzeHandler } from "./core.js";
import { silentLogger } from "./log.js";
import { StaticTenantStore } from "./tenants.js";
import { acme, globex, okResponse, txn } from "../test/fixtures.js";

const qa = { ...acme, allow_channel_override: true }; // acme is stable by default
const setup = (tenants = [qa, globex]) => {
  const calls: AgentInvocation[] = [];
  const handle = createAnalyzeHandler({
    tenants: new StaticTenantStore(tenants),
    invoker: { invoke: vi.fn(async (inv: AgentInvocation) => (calls.push(inv), okResponse(inv))) },
    logger: silentLogger,
    runId: () => "run_test_0000000001",
  });
  const call = (clientId: string, requestedChannel?: string) =>
    handle({ clientId, rawBody: JSON.stringify({ transactions: [txn("t-1")] }), requestId: "r", requestedChannel });
  return { call, calls };
};

describe("release channel override (QA tenants only)", () => {
  it("uses the tenant's ring when no override is requested", async () => {
    const { call, calls } = setup();
    expect((await call("client-acme")).statusCode).toBe(200);
    expect(calls[0]!.tenant.channel).toBe("stable");
  });

  it("lets an allow_channel_override tenant pin canary", async () => {
    const { call, calls } = setup();
    expect((await call("client-acme", "canary")).statusCode).toBe(200);
    expect(calls[0]!.tenant.channel).toBe("canary");
  });

  it("forbids the override for ordinary tenants and never invokes the agent", async () => {
    const { call, calls } = setup([acme, { ...globex, allow_channel_override: false }]);
    const r = await call("client-globex", "stable");
    expect(r.statusCode).toBe(403);
    expect(ErrorBodySchema.parse(JSON.parse(r.body)).error.code).toBe("forbidden");
    expect(calls).toHaveLength(0);
  });

  it("rejects unknown channel names", async () => {
    const { call } = setup();
    expect((await call("client-acme", "prod")).statusCode).toBe(400);
  });
});
