/** Wires runtime settings into pipeline dependencies (models, MCP history, events, persistence). */
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { PORTS } from "@risk-monitor/contracts";
import { DynamoHistoryRepository, InMemoryHistoryRepository, startHistoryServer, type RunningHistoryServer } from "@risk-monitor/mcp-history";
import { loadPrompt, type RuntimeSettings } from "./config.js";
import { STUB_MODEL_ID, bedrockModelFactory, stubModelFactory } from "./llm/models.js";
import { DisabledPublisher, EventBridgePublisher, LocalWebhookPublisher, type EventPublisher } from "./notify/publisher.js";
import { DynamoPersistence } from "./persistence.js";
import type { PipelineDeps } from "./pipeline.js";
import { logger } from "./telemetry.js";
import { McpHistoryClient, NullHistoryClient, type HistoryClient } from "./tools/history.js";

export interface Bootstrapped {
  deps: PipelineDeps;
  embeddedMcp?: RunningHistoryServer;
  close(): Promise<void>;
}

export const createPublisher = (s: RuntimeSettings): EventPublisher => {
  if (s.eventsMode === "eventbridge") {
    if (!s.eventBusName) throw new Error("EVENT_BUS_NAME is required when EVENTS_MODE=eventbridge");
    return new EventBridgePublisher(s.eventBusName, new EventBridgeClient(s.region ? { region: s.region } : {}));
  }
  if (s.eventsMode === "local") {
    if (!s.localWebhookBaseUrl) throw new Error("LOCAL_WEBHOOK_BASE_URL is required when EVENTS_MODE=local");
    return new LocalWebhookPublisher(s.localWebhookBaseUrl);
  }
  return new DisabledPublisher();
};

export const bootstrap = async (s: RuntimeSettings): Promise<Bootstrapped> => {
  const { config } = s;
  let embeddedMcp: RunningHistoryServer | undefined;
  let historyClient: HistoryClient;
  if (s.mcpHistoryUrl) {
    historyClient = new McpHistoryClient(s.mcpHistoryUrl);
  } else if (s.mcpEmbedded) {
    const repo = s.historyTable
      ? new DynamoHistoryRepository({
          tableName: s.historyTable,
          ...(s.region ? { region: s.region } : {}),
          ...(s.dynamodbEndpoint ? { endpoint: s.dynamodbEndpoint } : {}),
        })
      : new InMemoryHistoryRepository();
    embeddedMcp = await startHistoryServer({ host: "127.0.0.1", port: PORTS.mcpHistory, repo });
    historyClient = new McpHistoryClient(embeddedMcp.url);
    logger.info("mcp_embedded_started", { url: embeddedMcp.url, table: s.historyTable ?? "(in-memory)" });
  } else {
    historyClient = new NullHistoryClient();
    logger.warn("mcp_history_not_configured");
  }

  const stub = s.llmProvider === "stub";
  const deps: PipelineDeps = {
    config,
    prompts: {
      screen: loadPrompt(s.promptsDir, "screen", config.prompts.screen),
      review: loadPrompt(s.promptsDir, "review", config.prompts.review),
    },
    modelFactory: stub ? stubModelFactory() : bedrockModelFactory(config, s),
    modelIds: stub
      ? { screen: STUB_MODEL_ID, review: STUB_MODEL_ID }
      : { screen: config.models.screen.model_id, review: config.models.review.model_id },
    guardrailEnabled: !stub && !!s.guardrail,
    historyClient,
    publisher: createPublisher(s),
    ...(s.resultsTable || s.historyTable
      ? {
          persistence: new DynamoPersistence({
            ...(s.resultsTable ? { resultsTable: s.resultsTable } : {}),
            ...(s.historyTable ? { historyTable: s.historyTable } : {}),
            ...(s.region ? { region: s.region } : {}),
            ...(s.dynamodbEndpoint ? { endpoint: s.dynamodbEndpoint } : {}),
          }),
        }
      : {}),
  };
  return {
    deps,
    ...(embeddedMcp ? { embeddedMcp } : {}),
    close: async () => {
      await historyClient.close?.();
      await embeddedMcp?.close();
    },
  };
};
