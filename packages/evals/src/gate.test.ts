import { describe, expect, it } from "vitest";
import { loadGate, loadPrompts, promptSetKey } from "./gate.js";
import { loadSet } from "./scenarios.js";

describe("gate config and versioned sets", async () => {
  const gate = await loadGate();
  const prompts = await loadPrompts();

  it("names exactly one holdout set, plus regression sets, that exist and validate", async () => {
    expect(gate.sets.filter((s) => s.role === "holdout")).toHaveLength(1);
    expect(gate.sets.some((s) => s.role === "regression")).toBe(true);
    for (const s of gate.sets) {
      const set = await loadSet(s.name, s.version);
      expect(set.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(set.scenarios.length).toBeGreaterThan(5);
    }
  });

  it("no two gated sets share a scenario or transaction id", async () => {
    const sets = await Promise.all(gate.sets.map((s) => loadSet(s.name, s.version)));
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const set of sets)
      for (const id of set.scenarios.flatMap((s) => [s.id, ...s.transactions.map((t) => t.transaction_id)])) {
        if (seen.has(id)) dupes.push(id);
        seen.add(id);
      }
    expect(dupes).toEqual([]);
  });

  it("holdout covers every tag and both tenants", async () => {
    const h = gate.sets.find((s) => s.role === "holdout")!;
    const set = await loadSet(h.name, h.version);
    expect(new Set(set.scenarios.flatMap((s) => s.tags))).toEqual(new Set(["fraud", "legit_but_odd", "injection", "normal"]));
    expect(new Set(set.scenarios.map((s) => s.tenant))).toEqual(new Set(["acme-bank", "globex-pay"]));
  });

  it("loads every prompt version with a hash; the prompt-set key depends on content, not labels", () => {
    expect(prompts.some((p) => p.role === "screen" && p.version === "1.0.0")).toBe(true);
    const k1 = promptSetKey(prompts, { screen: "1.0.0", review: "1.0.0" });
    const k2 = promptSetKey(prompts, { screen: "1.0.1", review: "1.0.1" });
    expect(k1.key).toMatch(/^PROMPTS#[0-9a-f]{24}$/);
    expect(k1.key).not.toBe(k2.key);
    const tampered = prompts.map((p) => (p.role === "screen" && p.version === "1.0.0" ? { ...p, sha256: "0".repeat(64) } : p));
    expect(promptSetKey(tampered, { screen: "1.0.0", review: "1.0.0" }).key).not.toBe(k1.key);
    expect(() => promptSetKey(prompts, { screen: "9.9.9", review: "1.0.0" })).toThrow(/unknown prompt/);
  });
});
