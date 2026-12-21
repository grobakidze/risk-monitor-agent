import { BedrockModel, type Model } from "@strands-agents/sdk";
import type { AppConfig } from "@risk-monitor/contracts";
import type { RuntimeSettings } from "../config.js";
import type { StageRequest } from "../stages/inputs.js";
import { stubPlanFor } from "./stub-logic.js";
import { StubModel } from "./stub-model.js";

/** Creates the model for one stage call. The stub derives its scripted answer from the same stage input. */
export type ModelFactory = (req: StageRequest) => Model;

export const STUB_MODEL_ID = "stub";

/** Anthropic models on Bedrock (direct, inference-profile or ARN ids). */
export const isAnthropicModel = (modelId: string) => /(^|[.:/])anthropic\./.test(modelId);

/**
 * Model families that reject a forced tool_choice (`any`/`tool`) with a 400 (Claude 5.5-generation, Fable, Mythos).
 * For these, Strands must not force its structured-output tool on retry. Other models (e.g. Amazon Nova,
 * Claude 4.x) keep Strands' default: structured output through tool use, forced on retry.
 */
export const rejectsForcedToolChoice = (modelId: string) =>
  isAnthropicModel(modelId) && /claude-(?:(?:opus|sonnet|haiku)-5|fable|mythos)/.test(modelId);

export const bedrockModelOptions = (
  modelCfg: AppConfig["models"]["screen"],
  settings: Pick<RuntimeSettings, "region" | "guardrail">,
) => {
  const id = modelCfg.model_id;
  // `effort` is an Anthropic request field (output_config.effort via additionalModelRequestFields). Sent only when
  // configured AND the model is Anthropic, so non-Anthropic models (e.g. Nova) never get Anthropic-only fields.
  const effort = modelCfg.effort && isAnthropicModel(id) ? modelCfg.effort : undefined;
  return {
    modelId: id,
    ...(settings.region ? { region: settings.region } : {}),
    maxTokens: 4096, // within Nova Pro's output limit; ~25 verdicts need far less
    ...(modelCfg.temperature !== undefined ? { temperature: modelCfg.temperature } : {}),
    ...(effort ? { additionalRequestFields: { output_config: { effort } } } : {}),
    ...(settings.guardrail
      ? {
          guardrailConfig: {
            guardrailIdentifier: settings.guardrail.id,
            guardrailVersion: settings.guardrail.version,
            trace: "enabled" as const,
          },
        }
      : {}),
    ...(rejectsForcedToolChoice(id) ? { modelInfo: { capabilities: { forcedToolChoice: false } } } : {}),
  };
};

export const bedrockModelFactory =
  (config: AppConfig, settings: Pick<RuntimeSettings, "region" | "guardrail">): ModelFactory =>
  (req) =>
    new BedrockModel(bedrockModelOptions(config.models[req.role], settings));

export const stubModelFactory = (): ModelFactory => (req) => new StubModel(stubPlanFor(req), STUB_MODEL_ID);
