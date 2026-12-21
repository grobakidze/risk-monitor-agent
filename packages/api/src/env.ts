import { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { API_ENV } from "@risk-monitor/contracts";
import { createAnalyzeHandler, type AnalyzeHandler } from "./core.js";
import { AgentCoreInvoker, HttpAgentInvoker, type AgentInvoker } from "./invokers.js";
import { jsonLogger } from "./log.js";
import { DynamoTenantStore, FileTenantStore, type TenantStore } from "./tenants.js";

type Env = Record<string, string | undefined>;

const required = (env: Env, name: string) => {
  const v = env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
};

export const tenantStoreFromEnv = (env: Env = process.env): TenantStore => {
  const source = env[API_ENV.TENANTS_SOURCE] ?? (env[API_ENV.TENANTS_TABLE] ? "dynamodb" : "file");
  if (source === "dynamodb") {
    const endpoint = env.DYNAMODB_ENDPOINT; // local dynamodb only
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient(endpoint ? { endpoint } : {}));
    return new DynamoTenantStore(doc, required(env, API_ENV.TENANTS_TABLE));
  }
  return new FileTenantStore(env[API_ENV.TENANTS_FILE] || undefined);
};

export const invokerFromEnv = (env: Env = process.env): AgentInvoker => {
  const mode = env[API_ENV.INVOKE_MODE] ?? (env[API_ENV.AGENT_RUNTIME_ARN] ? "agentcore" : "http");
  if (mode === "agentcore") {
    return new AgentCoreInvoker(new BedrockAgentCoreClient({}), required(env, API_ENV.AGENT_RUNTIME_ARN));
  }
  return new HttpAgentInvoker(env[API_ENV.AGENT_HTTP_URL] || "http://localhost:8080");
};

export const budgetFromEnv = (env: Env = process.env): number | undefined => {
  const v = Number(env[API_ENV.REQUEST_BUDGET_MS]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
};

let cached: AnalyzeHandler | undefined;
/** Lazily built once per Lambda container / process. */
export const defaultAnalyzeHandler = (): AnalyzeHandler =>
  (cached ??= createAnalyzeHandler({
    tenants: tenantStoreFromEnv(),
    invoker: invokerFromEnv(),
    logger: jsonLogger({ service: "risk-monitor-api" }),
    requestBudgetMs: budgetFromEnv(),
  }));
