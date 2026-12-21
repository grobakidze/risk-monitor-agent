/** Scripted Strands models for tests: hang, throw, guardrail intervention, custom plans. */
import { Model, ModelThrottledError, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from "@strands-agents/sdk";
import { stubPlanFor } from "../src/llm/stub-logic.js";
import { StubModel, type StubPlan } from "../src/llm/stub-model.js";
import type { ModelFactory } from "../src/llm/models.js";
import type { StageRequest } from "../src/stages/inputs.js";

abstract class TestModel extends Model<BaseModelConfig> {
  updateConfig() {}
  getConfig() {
    return { modelId: "test" };
  }
}

/** Never answers and ignores cancellation on purpose: the pipeline must still cut it off. */
export class HangingModel extends TestModel {
  async *stream(): AsyncIterable<ModelStreamEvent> {
    await new Promise(() => undefined);
  }
}

export class ThrowingModel extends TestModel {
  calls = 0;
  constructor(private readonly err: Error = new ModelThrottledError("ThrottlingException: rate exceeded")) {
    super();
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    this.calls++;
    throw this.err;
  }
}

/** Emits stopReason guardrailIntervened when `marker` appears in a guardContent block; otherwise delegates. */
export class GuardrailModel extends TestModel {
  seenGuardContent = false;
  constructor(
    private readonly marker: RegExp,
    private readonly inner: Model,
  ) {
    super();
  }
  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    const guarded = messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "guardContentBlock")
      .map((b) => (b as { text?: { text: string } }).text?.text ?? "");
    if (guarded.length) this.seenGuardContent = true;
    if (guarded.some((t) => this.marker.test(t))) {
      yield { type: "modelMessageStartEvent", role: "assistant" };
      yield { type: "modelContentBlockDeltaEvent", delta: { type: "textDelta", text: "[Assistant output redacted.]" } };
      yield { type: "modelContentBlockStopEvent" };
      yield { type: "modelMessageStopEvent", stopReason: "guardrailIntervened" };
      return;
    }
    yield* this.inner.stream(messages, options);
  }
}

/** Factory that lets a test override the model per role, defaulting to the stub. */
export const factory =
  (over: { screen?: (r: StageRequest) => Model; review?: (r: StageRequest) => Model }): ModelFactory =>
  (req) =>
    over[req.role]?.(req) ?? new StubModel(stubPlanFor(req));

export const planned = (fn: (req: StageRequest) => StubPlan) => (req: StageRequest) => new StubModel(fn(req));
