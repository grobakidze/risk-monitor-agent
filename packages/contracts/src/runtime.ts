/**
 * Runtime contract: ports, env vars, DynamoDB keys, deterministic ids.
 * FROZEN after phase 0, like schemas.ts.
 */
import { createHash, randomUUID } from "node:crypto";

/* ------------------------------------------------------------------ */
/* Ports (local / compose). The agent port is fixed by AgentCore.      */
/* ------------------------------------------------------------------ */
export const PORTS = {
  gateway: 3000, // packages/api local gateway (POST /v1/analyze)
  agent: 8080, // AgentCore contract: GET /ping, POST /invocations
  mcpHistory: 8081, // MCP streamable HTTP at /mcp
  mockWebhook: 9000, // POST /webhook/:tenant_id, GET /received?tenant_id=
  dynamodbLocal: 8000,
  console: 5173,
} as const;

/* ------------------------------------------------------------------ */
/* Environment variables, by consumer                                  */
/* ------------------------------------------------------------------ */
export const AGENT_ENV = {
  PORT: "PORT", // default 8080
  AWS_REGION: "AWS_REGION",
  LLM_PROVIDER: "LLM_PROVIDER", // "bedrock" | "stub"
  SCREEN_MODEL_ID: "SCREEN_MODEL_ID", // overrides config/defaults.json
  REVIEW_MODEL_ID: "REVIEW_MODEL_ID",
  REVIEW_ENABLED: "REVIEW_ENABLED", // "true" | "false", overrides config
  GUARDRAIL_ID: "GUARDRAIL_ID", // optional; no guardrail if unset
  GUARDRAIL_VERSION: "GUARDRAIL_VERSION",
  EVENTS_MODE: "EVENTS_MODE", // "eventbridge" | "local" | "disabled"
  EVENT_BUS_NAME: "EVENT_BUS_NAME",
  LOCAL_WEBHOOK_BASE_URL: "LOCAL_WEBHOOK_BASE_URL", // e.g. http://mock-webhook:9000/webhook
  RESULTS_TABLE: "RESULTS_TABLE",
  HISTORY_TABLE: "HISTORY_TABLE",
  DYNAMODB_ENDPOINT: "DYNAMODB_ENDPOINT", // local only
  MCP_HISTORY_URL: "MCP_HISTORY_URL", // e.g. http://mcp-history:8081/mcp; if unset and MCP_EMBEDDED=true, agent starts it in-process
  MCP_EMBEDDED: "MCP_EMBEDDED", // "true" in AgentCore (single container)
  // Additive: explicit history source. "gateway" | "embedded" | "url" | "none".
  // If unset: MCP_HISTORY_URL -> url, else MCP_EMBEDDED=true -> embedded, else none.
  HISTORY_MODE: "HISTORY_MODE",
  HISTORY_GATEWAY_URL: "HISTORY_GATEWAY_URL", // AgentCore Gateway MCP endpoint (…/mcp), SigV4-signed by the agent role
  PROMPTS_DIR: "PROMPTS_DIR", // default /app/prompts
  CONFIG_PATH: "CONFIG_PATH", // default /app/config/defaults.json
  LOG_LEVEL: "LOG_LEVEL",
} as const;

export const API_ENV = {
  INVOKE_MODE: "INVOKE_MODE", // "agentcore" | "http"
  AGENT_RUNTIME_ARN: "AGENT_RUNTIME_ARN", // agentcore mode
  AGENT_HTTP_URL: "AGENT_HTTP_URL", // http mode, e.g. http://agent:8080
  TENANTS_SOURCE: "TENANTS_SOURCE", // "dynamodb" | "file"
  TENANTS_TABLE: "TENANTS_TABLE",
  TENANTS_FILE: "TENANTS_FILE", // default config/tenants.local.json
  LOCAL_TOKENS: "LOCAL_TOKENS", // local gateway only: JSON {"<bearer token>":"<client_id>"}
  COGNITO_USER_POOL_ID: "COGNITO_USER_POOL_ID", // Function URL fallback: aws-jwt-verify
  COGNITO_CLIENT_IDS: "COGNITO_CLIENT_IDS", // comma-separated allowed client ids
  REQUEST_BUDGET_MS: "REQUEST_BUDGET_MS", // overrides config limits.request_budget_ms
  CONSOLE_CLIENT_IDS: "CONSOLE_CLIENT_IDS", // comma-separated user-facing (console) app clients: tenant from the group claim
  CORS_ALLOWED_ORIGINS: "CORS_ALLOWED_ORIGINS", // comma-separated exact origins echoed in Access-Control-Allow-Origin
} as const;

/**
 * Console users belong to exactly one tenant via a Cognito group named `${TENANT_GROUP_PREFIX}<tenant_id>`.
 * The adapter reads the group from the verified access token (`cognito:groups`); the body never chooses the tenant.
 */
export const TENANT_GROUP_PREFIX = "tenant-";
export const tenantGroupName = (tenantId: string) => `${TENANT_GROUP_PREFIX}${tenantId}`;

/* ------------------------------------------------------------------ */
/* DynamoDB keys (all tables: pk/sk string attributes)                 */
/* ------------------------------------------------------------------ */
export const keys = {
  /** tenants table: pk only */
  tenant: (tenantId: string) => ({ pk: `TENANT#${tenantId}`, sk: "PROFILE" }),
  /** results table */
  run: (tenantId: string, runId: string, isoTime: string) => ({
    pk: `TENANT#${tenantId}`,
    sk: `RUN#${isoTime}#${runId}`,
  }),
  /** history table: one item per analysed transaction */
  history: (tenantId: string, customerId: string, isoTime: string, txnId: string) => ({
    pk: `TENANT#${tenantId}#CUST#${customerId}`,
    sk: `TS#${isoTime}#${txnId}`,
  }),
  historyPk: (tenantId: string, customerId: string) => `TENANT#${tenantId}#CUST#${customerId}`,
};

/* ------------------------------------------------------------------ */
/* Deterministic ids                                                   */
/* ------------------------------------------------------------------ */
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** New run id: sortable-ish prefix + uuid (>= 33 chars together with tenant in session id). */
export const newRunId = () => `run_${Date.now().toString(36)}_${randomUUID()}`;

/** AgentCore runtimeSessionId: must be >= 33 chars [VERIFY exact limit]. */
export const sessionId = (tenantId: string, runId: string) => {
  const s = `${tenantId}.${runId}`;
  return s.length >= 33 ? s : s.padEnd(33, "0");
};

/** Idempotency key for RiskDetected; receivers dedupe on it. */
export const eventId = (runId: string, transactionId: string) =>
  `evt_${sha256(`${runId}:${transactionId}`).slice(0, 32)}`;

/** Seed for the audit sampler, reproducible from run_id. */
export const auditSeed = (runId: string) => parseInt(sha256(`audit:${runId}`).slice(0, 8), 16);

/** Pseudonymised customer id for logs / traces / metrics (never raw ids in telemetry). */
export const hashCustomerId = (tenantId: string, customerId: string) =>
  `cust_${sha256(`${tenantId}:${customerId}`).slice(0, 16)}`;
