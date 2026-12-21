import { describe, expect, it } from "vitest";
import { CustomerHistoryOutputSchema } from "@risk-monitor/contracts";
import { createHistoryLambdaHandler, gatewayToolName, UnknownToolError } from "../src/lambda.js";
import { matchesTool, stripGatewayPrefix } from "../src/gateway-tool.js";
import { InMemoryHistoryRepository, type HistoryRecord } from "../src/index.js";

const NOW = new Date("2026-12-21T12:00:00Z");
const rec = (p: Partial<HistoryRecord> & Pick<HistoryRecord, "customer_id" | "timestamp" | "amount">): HistoryRecord => ({
  tenant_id: "acme-bank",
  transaction_id: `t-${p.timestamp}`,
  currency: "GBP",
  merchant: "Tesco",
  ...p,
});
const repo = new InMemoryHistoryRepository([
  rec({ customer_id: "c1", timestamp: "2026-12-01T09:00:00Z", amount: 10 }),
  rec({ customer_id: "c1", timestamp: "2026-12-02T09:00:00Z", amount: 30, transaction_id: "batch-1" }),
  rec({ tenant_id: "globex-pay", customer_id: "c1", timestamp: "2026-12-04T10:00:00Z", amount: 5000 }),
]);
const ctx = (toolName: string, key: "custom" | "Custom" = "custom") => ({
  awsRequestId: "req-1",
  clientContext: { [key]: { bedrockAgentCoreToolName: toolName, bedrockAgentCoreGatewayId: "gw" } },
});

const setup = () => {
  const lines: Record<string, unknown>[] = [];
  const handler = createHistoryLambdaHandler({ repo, now: () => NOW, log: (l) => lines.push(l) });
  return { handler, lines };
};

describe("gateway tool naming", () => {
  it("strips the `${target}___` prefix", () => {
    expect(stripGatewayPrefix("customer-history___get_customer_history")).toBe("get_customer_history");
    expect(stripGatewayPrefix("get_customer_history")).toBe("get_customer_history");
    expect(matchesTool("t___get_customer_history", "get_customer_history")).toBe(true);
    expect(matchesTool("t___other", "get_customer_history")).toBe(false);
    expect(matchesTool("get_customer_history_v2", "get_customer_history")).toBe(false);
  });
  it("reads the tool name from client context (custom or Custom)", () => {
    expect(gatewayToolName(ctx("a___b"))).toBe("a___b");
    expect(gatewayToolName(ctx("a___b", "Custom"))).toBe("a___b");
    expect(gatewayToolName({})).toBeUndefined();
  });
});

describe("history Lambda target", () => {
  it("returns tenant-scoped profiles for a prefixed tool name, excluding batch ids", async () => {
    const { handler, lines } = setup();
    const out = await handler(
      { tenant_id: "acme-bank", customer_ids: ["c1"], lookback_days: 90, exclude_transaction_ids: ["batch-1"] },
      ctx("customer-history___get_customer_history"),
    );
    const c1 = CustomerHistoryOutputSchema.parse(out).customers[0]!;
    expect(c1.transaction_count).toBe(1); // other tenant and the excluded batch txn never count
    expect(c1.median_amount).toBe(10);
    const log = lines.find((l) => l.msg === "history_tool_ok")!;
    expect(log.latency_ms).toEqual(expect.any(Number));
    expect(JSON.stringify(log)).not.toContain('"c1"'); // customer ids are hashed in logs
  });

  it("defaults lookback_days and accepts a direct (non-gateway) invocation", async () => {
    const { handler } = setup();
    const out = await handler({ tenant_id: "acme-bank", customer_ids: ["c1"] });
    expect(out.customers[0]!.transaction_count).toBe(2);
  });

  it("rejects a missing tenant_id and logs without echoing the input", async () => {
    const { handler, lines } = setup();
    await expect(handler({ customer_ids: ["c1"] }, ctx("t___get_customer_history"))).rejects.toThrow();
    const err = lines.find((l) => l.msg === "history_tool_error")!;
    expect(err.error).toBe("invalid input");
    expect(JSON.stringify(err)).not.toContain("c1");
  });

  it("rejects unknown tools", async () => {
    const { handler } = setup();
    await expect(handler({ tenant_id: "acme-bank", customer_ids: ["c1"] }, ctx("t___drop_tables"))).rejects.toBeInstanceOf(
      UnknownToolError,
    );
  });
});
