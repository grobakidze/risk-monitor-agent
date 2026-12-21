import { describe, expect, it } from "vitest";
import { loadConfig, loadPrompt, loadSettings, stripFrontMatter } from "../src/config.js";
import { bedrockModelOptions, isAnthropicModel, rejectsForcedToolChoice } from "../src/llm/models.js";
import { ROOT } from "./helpers.js";

const env = { CONFIG_PATH: `${ROOT}config/defaults.json`, PROMPTS_DIR: `${ROOT}prompts` };

describe("config", () => {
  it("applies env overrides", () => {
    const c = loadConfig({ ...env, SCREEN_MODEL_ID: "s-model", REVIEW_MODEL_ID: "r-model", REVIEW_ENABLED: "false" });
    expect(c.models.screen.model_id).toBe("s-model");
    expect(c.models.review.model_id).toBe("r-model");
    expect(c.review.enabled).toBe(false);
  });
  it("rejects bad LLM_PROVIDER / EVENTS_MODE", () => {
    expect(() => loadSettings({ ...env, LLM_PROVIDER: "openai" })).toThrow();
    expect(() => loadSettings({ ...env, EVENTS_MODE: "sns" })).toThrow();
  });
  it("loads prompts without front matter and rejects path traversal", () => {
    const p = loadPrompt(`${ROOT}prompts`, "screen", "1.0.0");
    expect(p.startsWith("You are the first-line transaction risk screener")).toBe(true);
    expect(p).not.toContain("model_role:");
    expect(() => loadPrompt(`${ROOT}prompts`, "screen", "../../etc/passwd")).toThrow();
    expect(stripFrontMatter("---\na: 1\n---\nbody")).toBe("body");
    expect(stripFrontMatter("no front matter")).toBe("no front matter");
  });
  it("Anthropic model: effort + guardrail sent when configured", () => {
    const o = bedrockModelOptions({ model_id: "eu.anthropic.claude-sonnet-4-6", effort: "medium" }, { region: "eu-west-2", guardrail: { id: "gr-1", version: "3" } });
    expect(o).toMatchObject({
      modelId: "eu.anthropic.claude-sonnet-4-6",
      region: "eu-west-2",
      additionalRequestFields: { output_config: { effort: "medium" } },
      guardrailConfig: { guardrailIdentifier: "gr-1", guardrailVersion: "3", trace: "enabled" },
    });
    expect(o).not.toHaveProperty("modelInfo"); // Claude 4.6 accepts forced tool choice: Strands default
  });
  it("no effort in config -> no additionalRequestFields", () => {
    const o = bedrockModelOptions({ model_id: "eu.anthropic.claude-sonnet-4-6" }, { region: undefined, guardrail: undefined });
    expect(o).not.toHaveProperty("additionalRequestFields");
    expect(o).not.toHaveProperty("guardrailConfig");
  });
  it("non-Anthropic model (Nova) never gets Anthropic-only fields, even if effort is configured", () => {
    const o = bedrockModelOptions({ model_id: "amazon.nova-pro-v1:0", effort: "high" }, { region: "eu-west-2", guardrail: undefined });
    expect(o).not.toHaveProperty("additionalRequestFields");
    expect(o).not.toHaveProperty("modelInfo");
  });
  it("temperature from config reaches the Bedrock request; omitted means the model's default", () => {
    const c = loadConfig(env);
    expect(c.models.screen.temperature).toBe(0);
    expect(c.models.review.temperature).toBe(0);
    expect(bedrockModelOptions(c.models.screen, { region: "eu-west-2", guardrail: undefined })).toMatchObject({ temperature: 0 });
    expect(bedrockModelOptions({ model_id: "amazon.nova-pro-v1:0" }, { region: "eu-west-2", guardrail: undefined })).not.toHaveProperty("temperature");
  });
  it("model family detection", () => {
    expect(isAnthropicModel("amazon.nova-pro-v1:0")).toBe(false);
    expect(isAnthropicModel("global.anthropic.claude-opus-5-5")).toBe(true);
    expect(isAnthropicModel("arn:aws:bedrock:eu-west-2:1:inference-profile/eu.anthropic.claude-sonnet-4-6")).toBe(true);
    expect(rejectsForcedToolChoice("global.anthropic.claude-sonnet-5-5")).toBe(true);
    expect(rejectsForcedToolChoice("eu.anthropic.claude-sonnet-4-6")).toBe(false);
    expect(rejectsForcedToolChoice("amazon.nova-pro-v1:0")).toBe(false);
  });
});
