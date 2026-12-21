import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CustomerHistoryOutputSchema, HISTORY_TOOL_NAME } from "@risk-monitor/contracts";
import { InMemoryHistoryRepository, startHistoryServer, type HistoryRecord, type RunningHistoryServer } from "../src/index.js";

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
  rec({ customer_id: "c1", timestamp: "2026-12-02T09:30:00Z", amount: 20, merchant: "Rent Co" }),
  rec({ customer_id: "c1", timestamp: "2026-12-03T10:00:00Z", amount: 30 }),
  // outside lookback
  rec({ customer_id: "c1", timestamp: "2025-01-01T10:00:00Z", amount: 9999 }),
  // other tenant must never leak
  rec({ tenant_id: "globex-pay", customer_id: "c1", timestamp: "2026-12-04T10:00:00Z", amount: 5000, merchant: "Secret" }),
]);

let server: RunningHistoryServer;
let client: Client;

beforeAll(async () => {
  server = await startHistoryServer({ host: "127.0.0.1", port: 0, repo, now: () => NOW });
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
});
afterAll(async () => {
  await client?.close();
  await server?.close();
});

describe("mcp-history server", () => {
  it("lists the history tool", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain(HISTORY_TOOL_NAME);
  });

  it("returns tenant-scoped profiles matching the output schema", async () => {
    const res = await client.callTool({
      name: HISTORY_TOOL_NAME,
      arguments: { tenant_id: "acme-bank", customer_ids: ["c1", "unknown"], lookback_days: 90 },
    });
    const out = CustomerHistoryOutputSchema.parse(res.structuredContent);
    const c1 = out.customers.find((c) => c.customer_id === "c1")!;
    expect(c1.transaction_count).toBe(3);
    expect(c1.median_amount).toBe(20);
    expect(c1.known_merchants).toEqual(["Rent Co", "Tesco"]);
    expect(c1.known_merchants).not.toContain("Secret");
    expect(c1.usual_hours_utc).toEqual([9, 10]);
    expect(c1.first_seen).toBe("2026-12-01T09:00:00Z");
    const unknown = out.customers.find((c) => c.customer_id === "unknown")!;
    expect(unknown).toMatchObject({ transaction_count: 0, median_amount: null, first_seen: null });
  });

  it("rejects input without tenant_id", async () => {
    const res = await client.callTool({ name: HISTORY_TOOL_NAME, arguments: { customer_ids: ["c1"] } }).catch((e) => e);
    // v2 returns a tool error result (isError) or throws, depending on the validation stage
    const failed = res instanceof Error || (res as { isError?: boolean }).isError === true;
    expect(failed).toBe(true);
  });
});
