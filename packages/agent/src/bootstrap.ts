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
import { createSigV4Fetch } from "./tools/sigv4-fetch.js";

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

/**
 * MCP endpoint of a gateway: the gateway's MCP path is `/mcp`. Appended when the configured URL has no path,
 * since it is not documented whether the CloudFormation `GatewayUrl` attribute includes it. [VERIFY]
 */
export const gatewayMcpUrl = (raw: string): string => {
  const u = new URL(raw);
  if (u.pathname === "" || u.pathname === "/") u.pathname = "/mcp";
  return u.toString();
};

/** Builds the history client for the configured HISTORY_MODE. */
export const createHistoryClient = async (
  s: RuntimeSettings,
): Promise<{ historyClient: HistoryClient; embeddedMcp?: RunningHistoryServer }> => {
  switch (s.historyMode) {
    case "gateway": {
      if (!s.historyGatewayUrl) throw new Error("HISTORY_GATEWAY_URL is required when HISTORY_MODE=gateway");
      if (!s.region) throw new Error("AWS_REGION is required when HISTORY_MODE=gateway (SigV4 signing)");
      return {
        historyClient: new McpHistoryClient(gatewayMcpUrl(s.historyGatewayUrl), { fetch: createSigV4Fetch({ region: s.region }) }),
      };
    }
    case "url":
      if (!s.mcpHistoryUrl) throw new Error("MCP_HISTORY_URL is required when HISTORY_MODE=url");
      return { historyClient: new McpHistoryClient(s.mcpHistoryUrl) };
    case "embedded": {
      const repo = s.historyTable
        ? new DynamoHistoryRepository({
            tableName: s.historyTable,
            ...(s.region ? { region: s.region } : {}),
            ...(s.dynamodbEndpoint ? { endpoint: s.dynamodbEndpoint } : {}),
          })
        : new InMemoryHistoryRepository();
      const embeddedMcp = await startHistoryServer({ host: "127.0.0.1", port: PORTS.mcpHistory, repo });
      logger.info("mcp_embedded_started", { url: embeddedMcp.url, table: s.historyTable ?? "(in-memory)" });
      return { historyClient: new McpHistoryClient(embeddedMcp.url), embeddedMcp };
    }
    default:
      logger.warn("mcp_history_not_configured");
      return { historyClient: new NullHistoryClient() };
  }
};

export const bootstrap = async (s: RuntimeSettings): Promise<Bootstrapped> => {
  const { config } = s;
  const { historyClient, embeddedMcp } = await createHistoryClient(s);
  logger.info("history_source", { mode: s.historyMode });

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
