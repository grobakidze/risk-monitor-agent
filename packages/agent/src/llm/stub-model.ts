/**
 * Deterministic stub LLM implemented as a real Strands `Model`, so the stub path runs through the same Agent loop,
 * tool calls, tool guards and structured-output validation as Bedrock.
 *
 * Each turn it looks at which tools have already been called in the conversation and emits the next scripted
 * tool call, finishing with the structured-output tool.
 */
import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from "@strands-agents/sdk";

export const STRUCTURED_OUTPUT_TOOL = "strands_structured_output"; // the SDK's tool name; not exported publicly, so a test pins it

export interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

/** A plan of tool calls (in order) followed by a final structured output. */
export interface StubPlan {
  calls: ScriptedCall[];
  output: unknown;
}

const calledTools = (messages: Message[]) =>
  messages.flatMap((m) => m.content.filter((b) => b.type === "toolUseBlock").map((b) => (b as { name: string }).name));

export function* toolUseEvents(name: string, input: unknown, id: string): Generator<ModelStreamEvent> {
  yield { type: "modelMessageStartEvent", role: "assistant" };
  yield { type: "modelContentBlockStartEvent", start: { type: "toolUseStart", name, toolUseId: id } };
  yield { type: "modelContentBlockDeltaEvent", delta: { type: "toolUseInputDelta", input: JSON.stringify(input) } };
  yield { type: "modelContentBlockStopEvent" };
  yield { type: "modelMessageStopEvent", stopReason: "toolUse" };
  yield { type: "modelMetadataEvent", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
}

export class StubModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig;
  constructor(
    private readonly plan: StubPlan,
    modelId = "stub",
  ) {
    super();
    this.config = { modelId };
  }
  updateConfig(c: BaseModelConfig) {
    this.config = { ...this.config, ...c };
  }
  getConfig() {
    return this.config;
  }

  async *stream(messages: Message[], _options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    // One tool call per turn, so the number of tool calls so far is the index of the next scripted call.
    const turn = calledTools(messages).length;
    const next = this.plan.calls[turn];
    if (next) {
      yield* toolUseEvents(next.name, next.input, `stub-${turn}`);
      return;
    }
    yield* toolUseEvents(STRUCTURED_OUTPUT_TOOL, this.plan.output, `stub-${turn}-final`);
  }
}
