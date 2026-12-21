/**
 * Runs one Strands Agent call for a stage and classifies the outcome.
 *
 * Guardrail: Bedrock's `guardrail_intervened` surfaces in Strands as stopReason `guardrailIntervened` on the model
 * call (AfterModelCallEvent.stopData). With a structured-output schema the agent would otherwise retry, so a hook
 * records the intervention and cancels the agent.
 */
import {
  Agent,
  AfterModelCallEvent,
  DefaultModelRetryStrategy,
  type ContentBlockData,
  type Model,
  type RetryStrategy,
  type Tool,
} from "@strands-agents/sdk";
import type { z } from "zod";

export type StageOutcome<T> =
  | { status: "ok"; output: T; stopReason: string }
  | { status: "guardrail" }
  | { status: "timeout" }
  | { status: "error"; error: string; errorName: string };

export interface RunStageArgs<S extends z.ZodType> {
  name: string;
  model: Model;
  systemPrompt: string;
  tools: Tool[];
  content: ContentBlockData[];
  schema: S;
  cancelSignal: AbortSignal;
  maxTurns?: number;
  /** undefined = bounded default (3 attempts with backoff); null = no retries (tests). */
  retryStrategy?: RetryStrategy | null;
}

/** Resolves when the signal aborts, so a model that ignores cancellation can't hold the request past the cut-off. */
const aborted = (signal: AbortSignal) =>
  new Promise<"aborted">((resolve) => {
    if (signal.aborted) return resolve("aborted");
    signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });

export const runStage = async <S extends z.ZodType>(a: RunStageArgs<S>): Promise<StageOutcome<z.infer<S>>> => {
  if (a.cancelSignal.aborted) return { status: "timeout" };
  let guardrailHit = false;
  const agent = new Agent({
    name: a.name,
    model: a.model,
    systemPrompt: a.systemPrompt,
    tools: a.tools,
    printer: false,
    structuredOutputSchema: a.schema,
    retryStrategy: a.retryStrategy === undefined ? new DefaultModelRetryStrategy({ maxAttempts: 3 }) : a.retryStrategy,
  });
  agent.addHook(AfterModelCallEvent, (e) => {
    if (e.stopData?.stopReason === "guardrailIntervened") {
      guardrailHit = true;
      agent.cancel();
    }
  });
  try {
    const invocation = agent.invoke(a.content, {
      cancelSignal: a.cancelSignal,
      limits: { turns: a.maxTurns ?? 8, structuredOutputAttempts: 3 },
    });
    const result = await Promise.race([invocation, aborted(a.cancelSignal)]);
    if (result === "aborted") {
      invocation.catch(() => undefined); // let the abandoned invocation settle quietly
      return guardrailHit ? { status: "guardrail" } : { status: "timeout" };
    }
    if (guardrailHit || result.stopReason === "guardrailIntervened") return { status: "guardrail" };
    if (a.cancelSignal.aborted || result.stopReason === "cancelled") return { status: "timeout" };
    if (result.structuredOutput === undefined) {
      return { status: "error", error: `no structured output (stopReason=${result.stopReason})`, errorName: "NoStructuredOutput" };
    }
    return { status: "ok", output: result.structuredOutput as z.infer<S>, stopReason: result.stopReason };
  } catch (e) {
    if (guardrailHit) return { status: "guardrail" };
    if (a.cancelSignal.aborted) return { status: "timeout" };
    const err = e as Error;
    return { status: "error", error: err.message, errorName: err.name || err.constructor?.name || "Error" };
  }
};
