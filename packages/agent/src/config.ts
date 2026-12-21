import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_ENV, AppConfigSchema, type AppConfig } from "@risk-monitor/contracts";

export type Env = Record<string, string | undefined>;

export type LlmProvider = "bedrock" | "stub";
export type EventsMode = "eventbridge" | "local" | "disabled";
/** Where customer history comes from: AgentCore Gateway (AWS default), in-process MCP server, MCP URL, or nothing. */
export type HistoryMode = "gateway" | "embedded" | "url" | "none";
const HISTORY_MODES: readonly HistoryMode[] = ["gateway", "embedded", "url", "none"];

/** Everything the agent reads from the environment, resolved once at startup. */
export interface RuntimeSettings {
  config: AppConfig;
  port: number;
  region: string | undefined;
  llmProvider: LlmProvider;
  guardrail: { id: string; version: string } | undefined;
  eventsMode: EventsMode;
  eventBusName: string | undefined;
  localWebhookBaseUrl: string | undefined;
  resultsTable: string | undefined;
  historyTable: string | undefined;
  dynamodbEndpoint: string | undefined;
  mcpHistoryUrl: string | undefined;
  mcpEmbedded: boolean;
  historyMode: HistoryMode;
  historyGatewayUrl: string | undefined;
  promptsDir: string;
  logLevel: string;
}

const bool = (v: string | undefined) => (v === undefined ? undefined : v.toLowerCase() === "true");

/** Loads config/defaults.json and applies the env overrides defined in AGENT_ENV. */
export const loadConfig = (env: Env = process.env): AppConfig => {
  const path = env[AGENT_ENV.CONFIG_PATH] ?? "/app/config/defaults.json";
  const raw = AppConfigSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  const reviewEnabled = bool(env[AGENT_ENV.REVIEW_ENABLED]);
  return {
    ...raw,
    models: {
      screen: { ...raw.models.screen, model_id: env[AGENT_ENV.SCREEN_MODEL_ID] ?? raw.models.screen.model_id },
      review: { ...raw.models.review, model_id: env[AGENT_ENV.REVIEW_MODEL_ID] ?? raw.models.review.model_id },
    },
    review: { ...raw.review, enabled: reviewEnabled ?? raw.review.enabled },
  };
};

export const loadSettings = (env: Env = process.env): RuntimeSettings => {
  const provider = (env[AGENT_ENV.LLM_PROVIDER] ?? "bedrock").toLowerCase();
  if (provider !== "bedrock" && provider !== "stub") throw new Error(`LLM_PROVIDER must be bedrock|stub, got ${provider}`);
  const events = (env[AGENT_ENV.EVENTS_MODE] ?? "disabled").toLowerCase();
  if (!["eventbridge", "local", "disabled"].includes(events)) throw new Error(`EVENTS_MODE invalid: ${events}`);
  const gid = env[AGENT_ENV.GUARDRAIL_ID];
  const mcpHistoryUrl = env[AGENT_ENV.MCP_HISTORY_URL] || undefined;
  const mcpEmbedded = bool(env[AGENT_ENV.MCP_EMBEDDED]) ?? false;
  const historyGatewayUrl = env[AGENT_ENV.HISTORY_GATEWAY_URL] || undefined;
  const historyMode = resolveHistoryMode(env[AGENT_ENV.HISTORY_MODE], { mcpHistoryUrl, mcpEmbedded });
  if (historyMode === "gateway" && !historyGatewayUrl) throw new Error("HISTORY_GATEWAY_URL is required when HISTORY_MODE=gateway");
  if (historyMode === "url" && !mcpHistoryUrl) throw new Error("MCP_HISTORY_URL is required when HISTORY_MODE=url");
  return {
    config: loadConfig(env),
    port: Number(env[AGENT_ENV.PORT] ?? 8080),
    region: env[AGENT_ENV.AWS_REGION] ?? env.AWS_DEFAULT_REGION,
    llmProvider: provider,
    guardrail: gid ? { id: gid, version: env[AGENT_ENV.GUARDRAIL_VERSION] ?? "DRAFT" } : undefined,
    eventsMode: events as EventsMode,
    eventBusName: env[AGENT_ENV.EVENT_BUS_NAME],
    localWebhookBaseUrl: env[AGENT_ENV.LOCAL_WEBHOOK_BASE_URL],
    resultsTable: env[AGENT_ENV.RESULTS_TABLE] || undefined,
    historyTable: env[AGENT_ENV.HISTORY_TABLE] || undefined,
    dynamodbEndpoint: env[AGENT_ENV.DYNAMODB_ENDPOINT] || undefined,
    mcpHistoryUrl,
    mcpEmbedded,
    historyMode,
    historyGatewayUrl,
    promptsDir: env[AGENT_ENV.PROMPTS_DIR] ?? "/app/prompts",
    logLevel: env[AGENT_ENV.LOG_LEVEL] ?? "info",
  };
};

/** Explicit HISTORY_MODE wins; otherwise the legacy flags decide (MCP_HISTORY_URL, then MCP_EMBEDDED). */
export const resolveHistoryMode = (
  raw: string | undefined,
  legacy: { mcpHistoryUrl: string | undefined; mcpEmbedded: boolean },
): HistoryMode => {
  if (raw) {
    const m = raw.toLowerCase() as HistoryMode;
    if (!HISTORY_MODES.includes(m)) throw new Error(`HISTORY_MODE must be ${HISTORY_MODES.join("|")}, got ${raw}`);
    return m;
  }
  if (legacy.mcpHistoryUrl) return "url";
  return legacy.mcpEmbedded ? "embedded" : "none";
};

/** Strips a leading `---\n...\n---` YAML front-matter block. */
export const stripFrontMatter = (text: string): string => {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (m ? text.slice(m[0].length) : text).trim();
};

export const loadPrompt = (promptsDir: string, role: "screen" | "review", version: string): string => {
  if (!/^[0-9A-Za-z.\-]+$/.test(version)) throw new Error(`invalid prompt version: ${version}`);
  return stripFrontMatter(readFileSync(join(promptsDir, role, `${version}.md`), "utf8"));
};
