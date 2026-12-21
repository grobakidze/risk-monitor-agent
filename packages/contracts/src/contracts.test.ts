import { describe, expect, it } from "vitest";
import {
  AnalyzeRequestSchema,
  AppConfigSchema,
  ReleaseConfigSchema,
  TenantProfileSchema,
  auditSeed,
  eventId,
  sessionId,
} from "./index.js";
import defaults from "../../../config/defaults.json" with { type: "json" };
import release from "../../../config/release.json" with { type: "json" };
import tenants from "../../../config/tenants.local.json" with { type: "json" };

const txn = {
  transaction_id: "t-1",
  customer_id: "c-1",
  amount: 12.5,
  merchant: "Tesco\u0007 Express",
  timestamp: "2026-12-20T10:00:00Z",
};

describe("contracts", () => {
  it("accepts a valid request, defaults currency, strips control chars", () => {
    const r = AnalyzeRequestSchema.parse({ transactions: [txn] });
    expect(r.transactions[0]!.currency).toBe("GBP");
    expect(r.transactions[0]!.merchant).toBe("Tesco  Express");
  });

  it("rejects >25 transactions and duplicate ids", () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ ...txn, transaction_id: `t-${i}` }));
    expect(AnalyzeRequestSchema.safeParse({ transactions: many }).success).toBe(false);
    expect(AnalyzeRequestSchema.safeParse({ transactions: [txn, txn] }).success).toBe(false);
  });

  it("rejects non-positive amounts and bad timestamps", () => {
    expect(AnalyzeRequestSchema.safeParse({ transactions: [{ ...txn, amount: 0 }] }).success).toBe(false);
    expect(AnalyzeRequestSchema.safeParse({ transactions: [{ ...txn, timestamp: "yesterday" }] }).success).toBe(false);
  });

  it("ids are deterministic and session ids meet the minimum length", () => {
    expect(eventId("run_a", "t-1")).toBe(eventId("run_a", "t-1"));
    expect(eventId("run_a", "t-1")).not.toBe(eventId("run_a", "t-2"));
    expect(auditSeed("run_a")).toBe(auditSeed("run_a"));
    expect(sessionId("acme", "r1").length).toBeGreaterThanOrEqual(33);
  });

  it("config files match their schemas", () => {
    expect(() => AppConfigSchema.parse(defaults)).not.toThrow();
    expect(() => ReleaseConfigSchema.parse(release)).not.toThrow();
    for (const t of tenants) expect(() => TenantProfileSchema.parse(t)).not.toThrow();
  });
});
