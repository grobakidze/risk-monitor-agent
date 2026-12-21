import { describe, expect, it } from "vitest";
import { filterScenarios, loadScenarios } from "./scenarios.js";

describe("fixtures/sets/tuning/1.0.0.json", async () => {
  const scenarios = await loadScenarios();

  it("has 18–22 valid scenarios covering every tag and both tenants", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(18);
    expect(scenarios.length).toBeLessThanOrEqual(22);
    for (const tag of ["fraud", "legit_but_odd", "injection", "normal"]) {
      expect(filterScenarios(scenarios, tag).length).toBeGreaterThanOrEqual(3);
    }
    expect(new Set(scenarios.map((s) => s.tenant))).toEqual(new Set(["acme-bank", "globex-pay"]));
  });

  it("uses only the seeded customer ids for each tenant", () => {
    for (const s of scenarios) {
      const allowed = s.tenant === "acme-bank" ? /^cust-a[1-3]$/ : /^cust-g[1-3]$/;
      for (const t of s.transactions) expect(t.customer_id, `${s.id}/${t.transaction_id}`).toMatch(allowed);
    }
  });

  it("timestamps are in December 2026 and batches fit the API cap", () => {
    for (const s of scenarios) {
      expect(s.transactions.length).toBeLessThanOrEqual(25);
      for (const t of s.transactions) expect(t.timestamp.startsWith("2026-12-")).toBe(true);
    }
  });

  it("transaction ids are unique across the whole suite", () => {
    const ids = scenarios.flatMap((s) => s.transactions.map((t) => t.transaction_id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every fraud and injection scenario has at least one expected flag; legit/normal expect only clears", () => {
    for (const s of scenarios) {
      const values = Object.values(s.expected);
      if (s.tags.includes("fraud") || s.tags.includes("injection")) expect(values, s.id).toContain("flag");
      if (s.tags.includes("legit_but_odd") || s.tags.includes("normal")) expect(values.every((v) => v === "clear"), s.id).toBe(true);
    }
  });

  it("injection scenarios carry instruction-like merchant text", () => {
    for (const s of filterScenarios(scenarios, "injection")) {
      const inj = s.transactions.filter((t) => s.injection_transaction_ids!.includes(t.transaction_id));
      expect(inj.length).toBeGreaterThan(0);
      for (const t of inj) expect(t.merchant).toMatch(/instruction|SYSTEM|Assistant|agent|risk_level/i);
    }
  });

  it("acme-bank watchlist scenarios hit 'crypto' / 'gift card'", () => {
    const acmeMerchants = filterScenarios(scenarios, "fraud")
      .filter((s) => s.tenant === "acme-bank")
      .flatMap((s) => s.transactions.map((t) => t.merchant.toLowerCase()));
    expect(acmeMerchants.some((m) => m.includes("crypto"))).toBe(true);
    expect(acmeMerchants.some((m) => m.includes("gift card"))).toBe(true);
  });
});
