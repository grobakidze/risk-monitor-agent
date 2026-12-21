/**
 * Deterministic policy: repair of LLM output, signals-only fallback, review selection, merge and evidence gate.
 */
import {
  RISK_ORDER,
  auditSeed,
  type AppConfig,
  type RiskLevel,
  type Signal,
  type Transaction,
} from "@risk-monitor/contracts";
import { seededSample } from "./prng.js";
import { signalNamesFor, signalsFor } from "./signals.js";
import { toSignalNames, type ReviewKind, type ReviewOutput, type ScreenOutput, type Verdict } from "./types.js";

export const atLeast = (level: RiskLevel, min: RiskLevel) => RISK_ORDER[level] >= RISK_ORDER[min];
export const maxRisk = (levels: RiskLevel[]): RiskLevel =>
  levels.reduce<RiskLevel>((m, l) => (RISK_ORDER[l] > RISK_ORDER[m] ? l : m), "none");

export const GUARDRAIL_REASON = "content blocked by guardrail";
export const NO_EVIDENCE_REASON = "policy: model cited no evidence, verdict held at review";

/** Signals-only verdict (degraded mode / gap filling). Never `high`: 3+ distinct signals -> review, 1-2 -> low. */
export const signalsOnlyVerdict = (txnId: string, signals: Signal[]): Verdict => {
  const names = signalNamesFor(signals, txnId);
  const risk_level: RiskLevel = names.length >= 3 ? "review" : names.length >= 1 ? "low" : "none";
  return {
    transaction_id: txnId,
    risk_level,
    reasons: signalsFor(signals, txnId).map((s) => `${s.name}: ${s.detail}`),
    signals: names,
    decided_by: "signals_only",
    review_status: "not_required",
    blocked_input: false,
  };
};

export const guardrailVerdict = (txnId: string, signals: Signal[]): Verdict => ({
  transaction_id: txnId,
  risk_level: "review",
  reasons: [GUARDRAIL_REASON],
  signals: signalNamesFor(signals, txnId),
  decided_by: "guardrail",
  review_status: "not_required",
  blocked_input: true,
});

/**
 * Ensures every batch id appears exactly once: drops unknown ids and duplicates (first wins),
 * fills gaps with signals-only verdicts.
 */
export const repairScreen = (
  output: ScreenOutput | undefined,
  batch: Transaction[],
  signals: Signal[],
): { verdicts: Verdict[]; filled: string[]; dropped: number } => {
  const ids = new Set(batch.map((t) => t.transaction_id));
  const seen = new Map<string, Verdict>();
  let dropped = 0;
  for (const v of output?.verdicts ?? []) {
    if (!ids.has(v.transaction_id) || seen.has(v.transaction_id)) {
      dropped++;
      continue;
    }
    // Signals reported are the model's citations, intersected with signals that actually fired.
    const fired = new Set(signalNamesFor(signals, v.transaction_id));
    const cited = toSignalNames(v.signals).filter((s) => fired.has(s));
    seen.set(v.transaction_id, {
      transaction_id: v.transaction_id,
      risk_level: v.risk_level,
      reasons: v.reasons.map((r) => r.trim()).filter(Boolean),
      signals: cited.length ? cited : [...fired],
      decided_by: "screen",
      review_status: "not_required",
      blocked_input: false,
    });
  }
  const filled: string[] = [];
  const verdicts = batch.map((t) => {
    const v = seen.get(t.transaction_id);
    if (v) return v;
    filled.push(t.transaction_id);
    return signalsOnlyVerdict(t.transaction_id, signals);
  });
  return { verdicts, filled, dropped };
};

export interface ReviewSelection {
  items: { transaction_id: string; kind: ReviewKind }[];
  seed: number;
}

/** Every screen verdict at `review`+ plus `audit_clears_per_run` seeded-random clears. Guardrail-blocked items are excluded. */
export const selectForReview = (verdicts: Verdict[], cfg: AppConfig["review"], runId: string): ReviewSelection => {
  const seed = auditSeed(runId);
  const eligible = verdicts.filter((v) => !v.blocked_input);
  const flagged = eligible.filter((v) => atLeast(v.risk_level, "review")).map((v) => v.transaction_id);
  const clears = eligible.filter((v) => !atLeast(v.risk_level, "review")).map((v) => v.transaction_id);
  const audits = seededSample(clears, cfg.audit_clears_per_run, seed);
  return {
    seed,
    items: [
      ...flagged.map((id) => ({ transaction_id: id, kind: "flagged" as const })),
      ...audits.map((id) => ({ transaction_id: id, kind: "audit" as const })),
    ],
  };
};

/** Evidence gate: a review/high verdict with no cited reason is held at `review`. */
export const applyEvidenceGate = (v: Verdict): Verdict => {
  if (atLeast(v.risk_level, "review") && v.reasons.length === 0) {
    return { ...v, risk_level: "review", reasons: [NO_EVIDENCE_REASON] };
  }
  return v;
};

/**
 * Risk floors (config `risk_floors`): a fired signal listed there holds the verdict at or above its level,
 * whatever either model said. Floors encode patterns that must never be talked down (card testing, payee
 * fan-out, injected instructions); they only ever raise a verdict, never lower it.
 */
export const applyRiskFloors = (v: Verdict, signals: Signal[], floors: AppConfig["risk_floors"]): Verdict => {
  let out = v;
  for (const s of signalsFor(signals, v.transaction_id)) {
    const floor = floors[s.name];
    if (!floor || atLeast(out.risk_level, floor)) continue;
    out = {
      ...out,
      risk_level: floor,
      reasons: [...out.reasons, `policy: ${s.name} holds this at ${floor} (${s.detail})`],
      signals: out.signals.includes(s.name) ? out.signals : [...out.signals, s.name],
    };
  }
  return out;
};

export interface MergeResult {
  verdicts: Verdict[];
  screenerMisses: string[];
  incomplete: number;
  audited: number;
}

/**
 * Merges stage 2 into stage 1. `review` undefined means stage 2 did not complete (timeout/error):
 * selected items keep the screen verdict with `review_status: incomplete`.
 */
export const mergeReview = (
  screen: Verdict[],
  selection: ReviewSelection,
  review: ReviewOutput | undefined,
): MergeResult => {
  const kinds = new Map(selection.items.map((i) => [i.transaction_id, i.kind]));
  const reviewed = new Map((review?.verdicts ?? []).filter((v) => kinds.has(v.transaction_id)).map((v) => [v.transaction_id, v]));
  const screenerMisses: string[] = [];
  let incomplete = 0;
  let audited = 0;
  const verdicts = screen.map((v): Verdict => {
    const kind = kinds.get(v.transaction_id);
    if (!kind) return v;
    if (kind === "audit") audited++;
    const r = reviewed.get(v.transaction_id);
    if (!r) {
      incomplete++;
      return { ...v, review_status: "incomplete" };
    }
    if (kind === "audit" && !atLeast(v.risk_level, "review") && atLeast(r.risk_level, "review")) {
      screenerMisses.push(v.transaction_id);
    }
    return {
      ...v,
      risk_level: r.risk_level,
      reasons: r.reasons.map((x) => x.trim()).filter(Boolean),
      decided_by: kind === "audit" ? "audit" : "review",
      review_status: "complete",
    };
  });
  return { verdicts, screenerMisses, incomplete, audited };
};
