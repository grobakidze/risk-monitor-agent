import { describe, expect, it } from "vitest";
import type { Signal } from "@risk-monitor/contracts";
import { seededSample } from "../src/prng.js";
import {
  applyEvidenceGate,
  guardrailVerdict,
  mergeReview,
  NO_EVIDENCE_REASON,
  repairScreen,
  selectForReview,
  signalsOnlyVerdict,
} from "../src/policy.js";
import type { Verdict } from "../src/types.js";
import { txn } from "./helpers.js";

const v = (id: string, risk_level: Verdict["risk_level"], p: Partial<Verdict> = {}): Verdict => ({
  transaction_id: id,
  risk_level,
  reasons: risk_level === "none" ? [] : ["evidence"],
  signals: [],
  decided_by: "screen",
  review_status: "not_required",
  blocked_input: false,
  ...p,
});
const sig = (id: string, ...names: Signal["name"][]): Signal[] => names.map((name) => ({ transaction_id: id, name, detail: "d" }));

describe("seeded audit selection", () => {
  const verdicts = [v("a", "high"), v("b", "none"), v("c", "low"), v("d", "none"), v("e", "review"), v("f", "none")];
  it("selects all flags plus N clears, reproducibly from run_id", () => {
    const cfg = { enabled: true, audit_clears_per_run: 2 };
    const s1 = selectForReview(verdicts, cfg, "run_abc_123456");
    expect(selectForReview(verdicts, cfg, "run_abc_123456")).toEqual(s1);
    expect(s1.items.filter((i) => i.kind === "flagged").map((i) => i.transaction_id)).toEqual(["a", "e"]);
    const audits = s1.items.filter((i) => i.kind === "audit").map((i) => i.transaction_id);
    expect(audits).toHaveLength(2);
    audits.forEach((id) => expect(["b", "c", "d", "f"]).toContain(id));
  });
  it("different run ids explore different clears", () => {
    const picks = new Set(
      Array.from({ length: 30 }, (_, i) =>
        selectForReview(verdicts, { enabled: true, audit_clears_per_run: 1 }, `run_${i}_xxxxxx`).items.find((x) => x.kind === "audit")!.transaction_id,
      ),
    );
    expect(picks.size).toBeGreaterThan(1);
  });
  it("excludes guardrail-blocked items", () => {
    const s = selectForReview([v("a", "review", { blocked_input: true, decided_by: "guardrail" }), v("b", "high")], { enabled: true, audit_clears_per_run: 1 }, "run_x_000000");
    expect(s.items).toEqual([{ transaction_id: "b", kind: "flagged" }]);
  });
  it("seededSample is deterministic", () => {
    expect(seededSample([1, 2, 3, 4, 5], 3, 42)).toEqual(seededSample([1, 2, 3, 4, 5], 3, 42));
  });
});

describe("repairScreen", () => {
  it("fills gaps with signals-only, drops unknown ids and duplicates", () => {
    const batch = [txn({ transaction_id: "a" }), txn({ transaction_id: "b" })];
    const r = repairScreen(
      {
        narrative: "n",
        verdicts: [
          { transaction_id: "a", risk_level: "high", reasons: ["x"], signals: ["velocity", "bogus"] },
          { transaction_id: "a", risk_level: "none", reasons: [], signals: [] },
          { transaction_id: "zzz", risk_level: "high", reasons: ["x"], signals: [] },
        ],
      },
      batch,
      [...sig("a", "velocity"), ...sig("b", "duplicate", "round_amount", "unusual_hour")],
    );
    expect(r.verdicts.map((x) => [x.transaction_id, x.risk_level, x.decided_by])).toEqual([
      ["a", "high", "screen"],
      ["b", "review", "signals_only"],
    ]);
    expect(r.verdicts[0]!.signals).toEqual(["velocity"]);
    expect(r.filled).toEqual(["b"]);
    expect(r.dropped).toBe(2);
  });
});

describe("signals-only verdicts", () => {
  it("never high: 3+ -> review, 1-2 -> low, 0 -> none", () => {
    expect(signalsOnlyVerdict("a", sig("a", "velocity", "duplicate", "round_amount", "watchlist_merchant")).risk_level).toBe("review");
    expect(signalsOnlyVerdict("a", sig("a", "velocity", "duplicate")).risk_level).toBe("low");
    expect(signalsOnlyVerdict("a", sig("a", "velocity")).risk_level).toBe("low");
    expect(signalsOnlyVerdict("a", []).risk_level).toBe("none");
  });
});

describe("evidence gate", () => {
  it("downgrades high without reasons to review and annotates", () => {
    const g = applyEvidenceGate(v("a", "high", { reasons: [] }));
    expect(g.risk_level).toBe("review");
    expect(g.reasons).toEqual([NO_EVIDENCE_REASON]);
    expect(applyEvidenceGate(v("a", "high")).risk_level).toBe("high");
    expect(applyEvidenceGate(v("a", "low", { reasons: [] })).risk_level).toBe("low");
  });
});

describe("mergeReview", () => {
  const screen = [v("a", "high"), v("b", "none"), v("c", "low")];
  const selection = { seed: 1, items: [{ transaction_id: "a", kind: "flagged" as const }, { transaction_id: "b", kind: "audit" as const }] };

  it("stage 2 wins when complete; an audit upgrade is a screener miss", () => {
    const m = mergeReview(screen, selection, {
      verdicts: [
        { transaction_id: "a", risk_level: "review", agrees_with_screener: false, reasons: ["known payee"] },
        { transaction_id: "b", risk_level: "high", agrees_with_screener: false, reasons: ["missed card testing"] },
      ],
    });
    expect(m.verdicts.map((x) => [x.transaction_id, x.risk_level, x.decided_by, x.review_status])).toEqual([
      ["a", "review", "review", "complete"],
      ["b", "high", "audit", "complete"],
      ["c", "low", "screen", "not_required"],
    ]);
    expect(m.screenerMisses).toEqual(["b"]);
    expect(m.audited).toBe(1);
  });
  it("incomplete review keeps the screen verdict", () => {
    const m = mergeReview(screen, selection, undefined);
    expect(m.verdicts.map((x) => [x.risk_level, x.decided_by, x.review_status])).toEqual([
      ["high", "screen", "incomplete"],
      ["none", "screen", "incomplete"],
      ["low", "screen", "not_required"],
    ]);
    expect(m.incomplete).toBe(2);
  });
  it("an item the reviewer omitted is incomplete", () => {
    const m = mergeReview(screen, selection, { verdicts: [{ transaction_id: "a", risk_level: "high", agrees_with_screener: true, reasons: ["r"] }] });
    expect(m.verdicts[1]!.review_status).toBe("incomplete");
  });
});

describe("guardrail mapping", () => {
  it("maps to a blocked_input review verdict", () => {
    expect(guardrailVerdict("a", sig("a", "velocity"))).toEqual({
      transaction_id: "a",
      risk_level: "review",
      reasons: ["content blocked by guardrail"],
      signals: ["velocity"],
      decided_by: "guardrail",
      review_status: "not_required",
      blocked_input: true,
    });
  });
});
