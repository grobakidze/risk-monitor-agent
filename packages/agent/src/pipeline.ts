/**
 * The analysis pipeline for one /invocations call:
 * history -> signals -> stage 1 screen -> selection -> stage 2 review (deadline-bounded) -> merge -> evidence gate
 * -> notify (LLM requests + safety net) -> persist -> telemetry.
 */
import {
  AnalyzeResponseSchema,
  RISK_ORDER,
  hashCustomerId,
  type AgentInvocation,
  type AnalyzeResponse,
  type AppConfig,
  type Signal,
  type Transaction,
} from "@risk-monitor/contracts";
import type { RetryStrategy } from "@strands-agents/sdk";
import type { ModelFactory } from "./llm/models.js";
import { Notifier, createNotifyTool } from "./notify/notifier.js";
import type { EventPublisher } from "./notify/publisher.js";
import type { Persistence } from "./persistence.js";
import {
  applyEvidenceGate,
  applyRiskFloors,
  atLeast,
  guardrailVerdict,
  maxRisk,
  mergeReview,
  repairScreen,
  selectForReview,
  signalsOnlyVerdict,
  type ReviewSelection,
} from "./policy.js";
import { computeSignals, looksLikeInstruction } from "./signals.js";
import { buildReviewContent, buildScreenContent, type ReviewInput, type ScreenInput } from "./stages/inputs.js";
import { runStage, type StageOutcome } from "./stages/run-stage.js";
import { emitMetrics, logger as rootLogger, type Logger } from "./telemetry.js";
import { HistoryService, createHistoryTool, type HistoryClient } from "./tools/history.js";
import { ReviewOutputSchema, ScreenOutputSchema, type ReviewOutput, type ScreenOutput, type Verdict } from "./types.js";

export interface PipelineDeps {
  config: AppConfig;
  prompts: { screen: string; review: string };
  modelFactory: ModelFactory;
  modelIds: { screen: string; review: string };
  guardrailEnabled: boolean;
  historyClient: HistoryClient;
  publisher: EventPublisher;
  persistence?: Persistence;
  /** Model retry strategy override (null disables retries; tests). */
  retryStrategy?: RetryStrategy | null;
  log?: Logger;
  now?: () => number;
}

const summarise = (verdicts: Verdict[]) => {
  const c = (l: string) => verdicts.filter((v) => v.risk_level === l).length;
  return `${c("high")} high, ${c("review")} review, ${c("low")} low, ${c("none")} none`;
};

export const analyze = async (inv: AgentInvocation, deps: PipelineDeps): Promise<AnalyzeResponse> => {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const { config, modelIds } = deps;
  const tenant = inv.tenant;
  const log = (deps.log ?? rootLogger).child({ run_id: inv.run_id, tenant_id: tenant.tenant_id });
  const batch = inv.transactions;
  const byId = new Map(batch.map((t) => [t.transaction_id, t]));
  const promptVersion = { screen: config.prompts.screen, review: config.prompts.review };

  // Stage-2 cut-off: deadline minus the reserve for gate + publish + persistence. The screen stage shares it.
  const cutoff = inv.deadline_epoch_ms - config.limits.finalize_reserve_ms;
  const cutController = new AbortController();
  const cutTimer = setTimeout(() => cutController.abort(new Error("deadline")), Math.max(0, cutoff - now()));
  cutTimer.unref?.();

  try {
    log.info("run_start", {
      transactions: batch.length,
      customers: [...new Set(batch.map((t) => hashCustomerId(tenant.tenant_id, t.customer_id)))],
      budget_ms: inv.deadline_epoch_ms - t0,
    });

    // 1. History (fail-soft) + deterministic signals.
    const history = new HistoryService(
      deps.historyClient,
      tenant.tenant_id,
      batch.map((t) => t.customer_id),
      log,
      batch.map((t) => t.transaction_id),
    );
    const profiles = await history.prefetchAll();
    const signals: Signal[] = computeSignals(batch, config.signals, tenant, profiles);

    const notifier = new Notifier({ runId: inv.run_id, tenant, promptVersion, batch, publisher: deps.publisher, log });
    const historyTool = createHistoryTool(history);

    // 2. Stage 1: screen.
    const tScreen = now();
    let degraded = false;
    let narrative = "";
    let guardrailBlocked = 0;
    let screenVerdicts: Verdict[];

    const screen = async (txns: Transaction[]): Promise<StageOutcome<ScreenOutput>> => {
      const input: ScreenInput = {
        tenant,
        transactions: txns,
        signals: signals.filter((s) => txns.some((t) => t.transaction_id === s.transaction_id)),
        history: [...profiles.values()].filter((p) => txns.some((t) => t.customer_id === p.customer_id)),
      };
      return runStage({
        name: "screen",
        model: deps.modelFactory({ role: "screen", input }),
        systemPrompt: deps.prompts.screen,
        tools: [historyTool, createNotifyTool(notifier, "screen")],
        content: buildScreenContent(input, deps.guardrailEnabled),
        schema: ScreenOutputSchema,
        cancelSignal: cutController.signal,
        ...(deps.retryStrategy !== undefined ? { retryStrategy: deps.retryStrategy } : {}),
      });
    };

    const outcome = await screen(batch);
    if (outcome.status === "guardrail") {
      // The guardrail evaluates the batch as a whole. Attribute the block to transactions with instruction-like
      // merchant text (or to all, if none can be identified), then re-screen the rest once.
      const culprits = batch.filter((t) => looksLikeInstruction(t.merchant));
      const blocked = new Set((culprits.length ? culprits : batch).map((t) => t.transaction_id));
      guardrailBlocked = blocked.size;
      log.warn("guardrail_intervened", { stage: "screen", blocked: [...blocked] });
      const rest = batch.filter((t) => !blocked.has(t.transaction_id));
      const retry: StageOutcome<ScreenOutput> | undefined = rest.length ? await screen(rest) : undefined;
      const restVerdicts =
        retry?.status === "ok"
          ? repairScreen(retry.output, rest, signals).verdicts
          : rest.map((t) => signalsOnlyVerdict(t.transaction_id, signals));
      if (retry?.status === "ok") narrative = retry.output.narrative;
      if (retry && retry.status !== "ok") log.warn("screen_retry_failed", { status: retry.status });
      screenVerdicts = batch.map((t) =>
        blocked.has(t.transaction_id)
          ? guardrailVerdict(t.transaction_id, signals)
          : restVerdicts.find((v) => v.transaction_id === t.transaction_id)!,
      );
    } else if (outcome.status === "ok") {
      const repaired = repairScreen(outcome.output, batch, signals);
      if (repaired.filled.length || repaired.dropped) {
        log.warn("screen_output_repaired", { filled: repaired.filled, dropped: repaired.dropped });
      }
      screenVerdicts = repaired.verdicts;
      narrative = outcome.output.narrative;
    } else {
      degraded = true;
      log.error("screen_failed_degraded", {
        status: outcome.status,
        ...(outcome.status === "error" ? { error: outcome.error, error_name: outcome.errorName } : {}),
      });
      screenVerdicts = batch.map((t) => signalsOnlyVerdict(t.transaction_id, signals));
    }
    const screenMs = now() - tScreen;

    // 3. Stage 2: batched review of flags + seeded audit clears.
    const tReview = now();
    let verdicts = screenVerdicts;
    let selection: ReviewSelection | undefined;
    let screenerMisses: string[] = [];
    let reviewIncomplete = 0;
    let audited = 0;

    if (!config.review.enabled) {
      verdicts = verdicts.map((v) => ({ ...v, review_status: "disabled" as const }));
    } else if (!degraded) {
      selection = selectForReview(screenVerdicts, config.review, inv.run_id);
      log.info("review_selection", { audit_seed: selection.seed, items: selection.items });
      if (selection.items.length) {
        const input: ReviewInput = {
          tenant,
          items: selection.items.map((i) => {
            const v = screenVerdicts.find((x) => x.transaction_id === i.transaction_id)!;
            return {
              kind: i.kind,
              transaction: byId.get(i.transaction_id)!,
              screen: { risk_level: v.risk_level, reasons: v.reasons, signals: v.signals },
            };
          }),
          signals: signals.filter((s) => selection!.items.some((i) => i.transaction_id === s.transaction_id)),
          history: [...profiles.values()].filter((p) =>
            selection!.items.some((i) => byId.get(i.transaction_id)!.customer_id === p.customer_id),
          ),
        };
        const review = await runStage({
          name: "review",
          model: deps.modelFactory({ role: "review", input }),
          systemPrompt: deps.prompts.review,
          tools: [historyTool, createNotifyTool(notifier, "review")],
          content: buildReviewContent(input, deps.guardrailEnabled),
          schema: ReviewOutputSchema,
          cancelSignal: cutController.signal,
          ...(deps.retryStrategy !== undefined ? { retryStrategy: deps.retryStrategy } : {}),
        });
        let reviewOut: ReviewOutput | undefined;
        if (review.status === "ok") reviewOut = review.output;
        else {
          log.warn("review_incomplete", {
            status: review.status,
            ...(review.status === "error" ? { error: review.error, error_name: review.errorName } : {}),
          });
        }
        const merged = mergeReview(screenVerdicts, selection, reviewOut);
        verdicts = merged.verdicts;
        screenerMisses = merged.screenerMisses;
        reviewIncomplete = merged.incomplete;
        audited = merged.audited;
        if (screenerMisses.length) log.warn("screener_miss", { transactions: screenerMisses });
      }
    }
    const reviewMs = now() - tReview;

    // 4. Evidence gate, then notify.
    const final = verdicts.map(applyEvidenceGate).map((v) => applyRiskFloors(v, signals, config.risk_floors));
    const commit = await notifier.commit(final);

    const findings = final.map((v) => ({
      transaction_id: v.transaction_id,
      customer_id: byId.get(v.transaction_id)!.customer_id,
      risk_level: v.risk_level,
      decided_by: v.decided_by,
      review_status: v.review_status,
      reasons: v.reasons,
      signals: v.signals,
      blocked_input: v.blocked_input,
    }));
    const flagged = final.filter((v) => atLeast(v.risk_level, "review")).length;
    if (!narrative) {
      narrative = degraded
        ? `Model unavailable; signals-only verdicts: ${summarise(final)}.`
        : `Screened ${final.length} transactions: ${summarise(final)}.`;
    }

    const response: AnalyzeResponse = AnalyzeResponseSchema.parse({
      run_id: inv.run_id,
      tenant_id: tenant.tenant_id,
      prompt_version: promptVersion,
      models: { screen: modelIds.screen, review: config.review.enabled ? modelIds.review : null },
      degraded,
      summary: {
        total: final.length,
        flagged,
        audited,
        screener_misses: screenerMisses.length,
        review_incomplete: reviewIncomplete,
        highest_risk: maxRisk(final.map((v) => v.risk_level)),
        narrative,
      },
      findings,
      notification: commit.notification,
      timings_ms: { total: now() - t0, screen: screenMs, review: reviewMs },
    });

    // 5. Persistence (best-effort: never fails the request).
    if (deps.persistence) {
      const createdAt = new Date(t0).toISOString();
      await Promise.all([
        deps.persistence.saveRun({ response, createdAt, auditSeed: selection?.seed ?? null }),
        deps.persistence.saveHistory(tenant.tenant_id, inv.run_id, historySafe(batch, final, signals), new Map(final.map((v) => [v.transaction_id, v.risk_level]))),
      ]).catch((e) => log.error("persistence_failed", { error: (e as Error).message }));
    }

    // 6. Telemetry (hashed customer ids only).
    for (const f of findings.filter((f) => RISK_ORDER[f.risk_level] >= RISK_ORDER.review)) {
      log.info("finding_flagged", {
        transaction_id: f.transaction_id,
        customer: hashCustomerId(tenant.tenant_id, f.customer_id),
        risk_level: f.risk_level,
        decided_by: f.decided_by,
        signals: f.signals,
      });
    }
    response.timings_ms.total = now() - t0;
    emitMetrics(
      { TenantId: tenant.tenant_id, PromptVersion: `${promptVersion.screen}/${promptVersion.review}` },
      {
        Flagged: flagged,
        ScreenerMiss: screenerMisses.length,
        ReviewIncomplete: reviewIncomplete,
        EventPublishFailed: commit.failed,
        GuardrailBlocked: guardrailBlocked,
        Degraded: degraded ? 1 : 0,
        LatencyMs: response.timings_ms.total,
      },
      { run_id: inv.run_id },
    );
    log.info("run_complete", {
      flagged,
      audited,
      screener_misses: screenerMisses.length,
      review_incomplete: reviewIncomplete,
      degraded,
      notify_safety_net: commit.safetyNet.length,
      notify_llm_requested: notifier.requestedIds.length,
      events_published: commit.notification.event_ids.length,
      audit_seed: selection?.seed ?? null,
      timings_ms: response.timings_ms,
    });
    return response;
  } finally {
    clearTimeout(cutTimer);
  }
};

/**
 * Transactions that carried instruction-like text or were blocked by the guardrail are not added to history:
 * stored merchant names come back to the model later, outside the guardrail's guard content.
 */
export const historySafe = (batch: Transaction[], verdicts: Verdict[], signals: Signal[]): Transaction[] => {
  const unsafe = new Set([
    ...verdicts.filter((v) => v.blocked_input).map((v) => v.transaction_id),
    ...signals.filter((s) => s.name === "instruction_text").map((s) => s.transaction_id),
  ]);
  return batch.filter((t) => !unsafe.has(t.transaction_id));
};
