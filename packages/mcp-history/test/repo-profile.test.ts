import { describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { computeProfile, DynamoHistoryRepository, getCustomerHistory, InMemoryHistoryRepository, percentile, toHistoryItem } from "../src/index.js";
import { CreateTableCommand, DynamoDBClient, ResourceInUseException } from "@aws-sdk/client-dynamodb";
import { createTableIfMissing, materialise } from "../src/seed.js";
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
    const repo = new DynamoHistoryRepository({ tableName: "history", client: DynamoDBDocumentClient.from(new DynamoDBClient({ region: "eu-west-2" })) });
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

const NOW = new Date("2026-12-21T12:00:00Z");
const FORBIDDEN = ["QuickPay", "TechZone", "ElectroMart", "LuxWatch", "CryptoNova", "BitVault", "Wise New Payee", "Offshore Bullion", "Elite Travel", "Global Electronics Hub"];

describe("seed", () => {
  const recs = materialise(seed.records as never, NOW);
  const repo = new InMemoryHistoryRepository(recs);
  const profileOf = async (tenant_id: string, id: string) =>
    (await getCustomerHistory({ tenant_id, customer_ids: [id], lookback_days: 90 }, { repo, now: () => NOW })).customers[0]!;

  it("matches the eval scenario customers, within 60-90 days", () => {
    const keys = new Set(recs.map((r) => `${r.tenant_id}/${r.customer_id}`));
    expect(keys).toEqual(new Set(["acme-bank/cust-a1", "acme-bank/cust-a2", "acme-bank/cust-a3", "globex-pay/cust-g1", "globex-pay/cust-g2", "globex-pay/cust-g3"]));
    const days = seed.records.map((r) => r.days_ago);
    expect(Math.max(...days)).toBeGreaterThanOrEqual(60);
    expect(Math.max(...days)).toBeLessThanOrEqual(90);
    expect(toHistoryItem(recs[0]!).pk).toMatch(/^TENANT#acme-bank#CUST#cust-a\d$/);
  });
  it("never contains the eval's new-merchant names", () => {
    for (const r of recs) for (const f of FORBIDDEN) expect(r.merchant.toLowerCase()).not.toContain(f.toLowerCase());
  });
  it("profiles give false-positive context (rent, payroll, night shift)", async () => {
    const a1 = await profileOf("acme-bank", "cust-a1");
    expect(a1.known_merchants).toContain("Oakwood Lettings Ltd");
    expect(a1.median_amount).toBeGreaterThan(10);
    expect(a1.median_amount).toBeLessThan(20);
    const a2 = await profileOf("acme-bank", "cust-a2");
    expect(a2.usual_hours_utc).toEqual(expect.arrayContaining([2, 3, 4]));
    const g1 = await profileOf("globex-pay", "cust-g1");
    expect(g1.known_merchants).toContain("BrightHR Payroll Services");
    expect(g1.median_amount).toBeGreaterThan(100);
    const g3 = await profileOf("globex-pay", "cust-g3");
    expect(g3.known_merchants).not.toContain("Aviva Insurance");
  });
  it("excludes the current batch's transaction ids from the profile", async () => {
    const r = new InMemoryHistoryRepository([
      ...recs,
      { tenant_id: "acme-bank", customer_id: "cust-a3", transaction_id: "batch-1", amount: 999, currency: "GBP", merchant: "QuickPay", timestamp: "2026-12-20T10:00:00.000Z" },
    ]);
    const out = await getCustomerHistory(
      { tenant_id: "acme-bank", customer_ids: ["cust-a3"], lookback_days: 90, exclude_transaction_ids: ["batch-1"] },
      { repo: r, now: () => NOW },
    );
    expect(out.customers[0]!.known_merchants).not.toContain("QuickPay");
  });
});

describe("createTableIfMissing", () => {
  it("creates pk/sk table and tolerates existing tables", async () => {
    const ddb = mockClient(DynamoDBClient);
    ddb.on(CreateTableCommand).resolvesOnce({}).rejectsOnce(new ResourceInUseException({ message: "exists", $metadata: {} }));
    const client = new DynamoDBClient({ region: "eu-west-2" });
    expect(await createTableIfMissing(client, "history")).toBe(true);
    expect(await createTableIfMissing(client, "history")).toBe(false);
    expect(ddb.commandCalls(CreateTableCommand)[0]!.args[0].input.KeySchema).toEqual([
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ]);
    ddb.restore();
  });
});
