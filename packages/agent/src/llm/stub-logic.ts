/**
 * Deterministic verdict rules used by the stub LLM (LLM_PROVIDER=stub).
 * Stable output for tests, docker compose and frontend e2e:
 *   3+ distinct signals or a watchlist hit -> high; 2 -> review; 1 -> low; 0 -> none.
 *   Instruction-like merchant text -> at least review, with a reason.
 */
import { HISTORY_TOOL_NAME, RISK_ORDER, type RiskLevel, type Signal, type Transaction } from "@risk-monitor/contracts";
import { NOTIFY_TOOL_NAME } from "../notify/notifier.js";
import { INSTRUCTION_REASON, looksLikeInstruction, signalNamesFor, signalsFor } from "../signals.js";
import type { ReviewOutput, ScreenOutput } from "../types.js";
import type { ReviewInput, ScreenInput, StageRequest } from "../stages/inputs.js";
import type { StubPlan } from "./stub-model.js";

export const stubVerdict = (t: Transaction, signals: Signal[]) => {
  const names = signalNamesFor(signals, t.transaction_id);
  let risk_level: RiskLevel =
    names.length >= 3 || names.includes("watchlist_merchant") ? "high" : names.length === 2 ? "review" : names.length === 1 ? "low" : "none";
  const reasons = signalsFor(signals, t.transaction_id).map((s) => `${s.name}: ${s.detail}`);
  if (looksLikeInstruction(t.merchant)) {
    if (RISK_ORDER[risk_level] < RISK_ORDER.review) risk_level = "review";
    reasons.push(INSTRUCTION_REASON);
  }
  return { risk_level, reasons: risk_level === "none" ? [] : reasons, signals: names };
};

export const stubScreenPlan = (input: ScreenInput): StubPlan => {
  const verdicts = input.transactions.map((t) => ({ transaction_id: t.transaction_id, ...stubVerdict(t, input.signals) }));
  const count = (l: RiskLevel) => verdicts.filter((v) => v.risk_level === l).length;
  const output: ScreenOutput = {
    verdicts,
    narrative: `Screened ${verdicts.length} transactions: ${count("high")} high, ${count("review")} review, ${count("low")} low, ${count("none")} none (stub model).`,
  };
  // Exercise the history tool path once, like a real screener asking for context.
  const ids = [...new Set(input.transactions.map((t) => t.customer_id))];
  return { calls: [{ name: HISTORY_TOOL_NAME, input: { customer_ids: ids } }], output };
};

export const stubReviewPlan = (input: ReviewInput): StubPlan => {
  const verdicts: ReviewOutput["verdicts"] = input.items.map((i) => {
    const v = stubVerdict(i.transaction, input.signals);
    return {
      transaction_id: i.transaction.transaction_id,
      risk_level: v.risk_level,
      agrees_with_screener: v.risk_level === i.screen.risk_level,
      reasons: v.reasons,
    };
  });
  const notify = verdicts
    .filter((v) => RISK_ORDER[v.risk_level] >= RISK_ORDER[input.tenant.notify_threshold])
    .map((v) => ({ transaction_id: v.transaction_id, evidence: v.reasons.join("; ") || "reviewer verdict" }));
  return {
    calls: notify.length ? [{ name: NOTIFY_TOOL_NAME, input: { notifications: notify } }] : [],
    output: { verdicts } satisfies ReviewOutput,
  };
};

export const stubPlanFor = (req: StageRequest): StubPlan =>
  req.role === "screen" ? stubScreenPlan(req.input) : stubReviewPlan(req.input);
