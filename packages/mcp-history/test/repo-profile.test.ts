import { describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { computeProfile, DynamoHistoryRepository, getCustomerHistory, InMemoryHistoryRepository, percentile, toHistoryItem } from "../src/index.js";
import { materialise } from "../src/seed.js";
import seed from "../seed/demo-history.json" with { type: "json" };

describe("profile", () => {
  it("percentile interpolates", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 100], 0.95)).toBeCloseTo(59.05);
  });
  it("usual hours ignore one-off hours", () => {
    const recs = Array.from({ length: 20 }, (_, i) => ({
      tenant_id: "t", customer_id: "c", transaction_id: `${i}`, amount: 10, currency: "GBP", merchant: "m",
      timestamp: `2026-12-01T${i === 0 ? "03" : "12"}:00:00Z`,
    }));
    expect(computeProfile("c", recs).usual_hours_utc).toEqual([12]);
  });
});

describe("DynamoHistoryRepository", () => {
  it("queries by tenant-scoped pk and sk range", async () => {
    const ddb = mockClient(DynamoDBDocumentClient);
    ddb.on(QueryCommand).resolves({ Items: [{ amount: 5, timestamp: "2026-12-01T00:00:00Z" }] });
    const repo = new DynamoHistoryRepository({ tableName: "history", client: DynamoDBDocumentClient.from(new (await import("@aws-sdk/client-dynamodb")).DynamoDBClient({ region: "eu-west-2" })) });
    const out = await repo.listForCustomer("acme-bank", "c1", "2026-10-01T00:00:00.000Z", "2026-12-21T00:00:00.000Z");
    expect(out).toHaveLength(1);
    const input = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(input.ExpressionAttributeValues).toEqual({
      ":pk": "TENANT#acme-bank#CUST#c1",
      ":from": "TS#2026-10-01T00:00:00.000Z",
      ":to": "TS#2026-12-21T00:00:00.000Z~",
    });
    ddb.restore();
  });
});

describe("seed", () => {
  it("covers both tenants, ~6 customers, 60-90 days, with rent and payroll", () => {
    const recs = materialise(seed.records as never, new Date("2026-12-21T12:00:00Z"));
    expect(new Set(recs.map((r) => r.tenant_id))).toEqual(new Set(["acme-bank", "globex-pay"]));
    expect(new Set(recs.map((r) => r.customer_id)).size).toBe(6);
    const days = seed.records.map((r) => r.days_ago);
    expect(Math.max(...days)).toBeGreaterThanOrEqual(60);
    expect(Math.max(...days)).toBeLessThanOrEqual(90);
    expect(recs.some((r) => /rent/i.test(r.merchant))).toBe(true);
    expect(recs.some((r) => /payroll/i.test(r.merchant))).toBe(true);
    expect(toHistoryItem(recs[0]!).pk).toMatch(/^TENANT#acme-bank#CUST#cust-001$/);
  });
  it("seeded profile gives context to the rent payment", async () => {
    const repo = new InMemoryHistoryRepository(materialise(seed.records as never, new Date("2026-12-21T12:00:00Z")));
    const out = await getCustomerHistory(
      { tenant_id: "acme-bank", customer_ids: ["cust-001"], lookback_days: 90 },
      { repo, now: () => new Date("2026-12-21T12:00:00Z") },
    );
    expect(out.customers[0]!.known_merchants).toContain("Greenway Lettings Rent");
  });
});
