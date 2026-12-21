/**
 * AgentCore Gateway Lambda target for `get_customer_history`.
 *
 * Gateway input contract (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-lambda.html):
 * - `event` is the tool arguments object (properties of the tool's inputSchema);
 * - `context.clientContext.custom.bedrockAgentCoreToolName` is `${target}___${tool}`; we strip the prefix.
 * The return value is the tool result (JSON). A thrown error surfaces to the MCP caller as a tool error, and the
 * agent then continues with empty profiles (fail-soft, as with the embedded server).
 *
 * Tenant isolation: `tenant_id` is a required argument, but only the agent's execution role may invoke the gateway
 * (IAM inbound auth, `bedrock-agentcore:InvokeGateway` scoped to this gateway), and the agent injects it from the
 * trusted invocation; the model never sees this tool. This matches the trust model of the embedded MCP server.
 */
import { AGENT_ENV, HISTORY_TOOL_NAME, hashCustomerId, type CustomerHistoryOutput } from "@risk-monitor/contracts";
import { stripGatewayPrefix } from "./gateway-tool.js";
import { DynamoHistoryRepository, type HistoryRepository } from "./repo.js";
import { getCustomerHistory, HistoryToolServerInputSchema } from "./service.js";

/** The subset of the Lambda context we read. The Node runtime exposes the parsed client context as-is. */
export interface GatewayLambdaContext {
  awsRequestId?: string;
  clientContext?: { custom?: Record<string, unknown>; Custom?: Record<string, unknown> } | null;
}

export class UnknownToolError extends Error {}

export interface HistoryLambdaDeps {
  repo: HistoryRepository;
  now?: () => Date;
  log?: (line: Record<string, unknown>) => void;
}

const defaultLog = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

/** Gateway-provided tool name, or undefined when invoked directly (e.g. a console test event). */
export const gatewayToolName = (context: GatewayLambdaContext | undefined): string | undefined => {
  const custom = context?.clientContext?.custom ?? context?.clientContext?.Custom;
  const name = custom?.bedrockAgentCoreToolName;
  return typeof name === "string" ? name : undefined;
};

export const createHistoryLambdaHandler = ({ repo, now, log = defaultLog }: HistoryLambdaDeps) =>
  async (event: unknown, context?: GatewayLambdaContext): Promise<CustomerHistoryOutput> => {
    const started = Date.now();
    const rawTool = gatewayToolName(context);
    const tool = rawTool === undefined ? HISTORY_TOOL_NAME : stripGatewayPrefix(rawTool);
    try {
      if (tool !== HISTORY_TOOL_NAME) throw new UnknownToolError(`unknown tool: ${rawTool}`);
      const input = HistoryToolServerInputSchema.parse(event);
      const out = await getCustomerHistory(input, { repo, ...(now ? { now } : {}) });
      log({
        level: "info",
        msg: "history_tool_ok",
        tenant_id: input.tenant_id,
        customers: input.customer_ids.map((id) => hashCustomerId(input.tenant_id, id)),
        latency_ms: Date.now() - started,
        request_id: context?.awsRequestId,
      });
      return out;
    } catch (e) {
      // Never log the raw event: it contains customer ids.
      log({
        level: "error",
        msg: "history_tool_error",
        tool: rawTool,
        error: (e as Error).name === "ZodError" ? "invalid input" : (e as Error).message,
        latency_ms: Date.now() - started,
        request_id: context?.awsRequestId,
      });
      throw e;
    }
  };

let cached: ReturnType<typeof createHistoryLambdaHandler> | undefined;

/** Lambda entry point (bundled by infra/lib/history-gateway.ts). */
export const handler = (event: unknown, context?: GatewayLambdaContext) => {
  cached ??= (() => {
    const tableName = process.env[AGENT_ENV.HISTORY_TABLE];
    if (!tableName) throw new Error(`${AGENT_ENV.HISTORY_TABLE} is not set`);
    return createHistoryLambdaHandler({
      repo: new DynamoHistoryRepository({
        tableName,
        ...(process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {}),
      }),
    });
  })();
  return cached(event, context);
};
