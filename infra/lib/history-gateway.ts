/**
 * AgentCore Gateway in front of the customer-history tool.
 *
 *   agent (AgentCore Runtime, execution role) --SigV4/MCP--> Gateway (AWS_IAM inbound auth)
 *     --GATEWAY_IAM_ROLE--> Lambda target (packages/mcp-history/src/lambda.ts) --Query--> history table
 *
 * Why a Lambda target: it reuses the existing history service unchanged, needs no second container/runtime,
 * and the gateway invokes it with its own role (the only credential type Lambda targets support). An MCP-server
 * target would need the MCP server hosted behind HTTPS (e.g. a second AgentCore Runtime) plus outbound auth.
 *
 * Tool naming: the gateway exposes the tool as `${TARGET_NAME}___get_customer_history`; the agent resolves the
 * name via tools/list and the Lambda strips the prefix.
 * Docs: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-inbound-auth.html#gateway-inbound-auth-iam
 *       https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-lambda.html
 *       https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-tool-naming.html
 */
import { CfnOutput, Duration } from "aws-cdk-lib";
import * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import type * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";
import { AGENT_ENV, HISTORY_TOOL_NAME, MAX_BATCH } from "@risk-monitor/contracts";
import { HANDLER_ENTRIES, createHandler } from "./handlers.js";

const T = agentcore.SchemaDefinitionType;

/**
 * Gateway tool schema, mirroring the server input schema (contracts CustomerHistoryInputSchema +
 * exclude_transaction_ids). Gateway schemas support only type/description/properties/required/items,
 * so bounds are enforced by the Lambda's Zod validation. Kept in sync by infra/test/history-gateway.test.ts.
 */
export const HISTORY_TOOL_DEFINITION: agentcore.ToolDefinition = {
  name: HISTORY_TOOL_NAME,
  description:
    "Returns a spending profile (median, p95, known merchants, usual UTC hours, first seen) per customer for one tenant.",
  inputSchema: {
    type: T.OBJECT,
    properties: {
      tenant_id: { type: T.STRING, description: "Tenant id (injected by the agent from the trusted invocation)" },
      customer_ids: { type: T.ARRAY, items: { type: T.STRING }, description: `1-${MAX_BATCH} customer ids` },
      lookback_days: { type: T.INTEGER, description: "History window in days (1-365, default 90)" },
      exclude_transaction_ids: {
        type: T.ARRAY,
        items: { type: T.STRING },
        description: "Current batch's transaction ids, never counted as history",
      },
    },
    required: ["tenant_id", "customer_ids"],
  },
};

export interface HistoryGatewayProps {
  historyTable: dynamodb.ITable;
  /** Inline stub instead of bundling the Lambda (tests). */
  stubHandlers: boolean;
}

export class HistoryGateway extends Construct {
  static readonly GATEWAY_NAME = "risk-monitor-history";
  static readonly TARGET_NAME = "customer-history";

  readonly gateway: agentcore.Gateway;
  readonly target: agentcore.GatewayTarget;
  readonly fn: lambda.Function;

  constructor(scope: Construct, id: string, props: HistoryGatewayProps) {
    super(scope, id);

    this.fn = createHandler(this, "HistoryToolFn", {
      entry: HANDLER_ENTRIES.historyTool,
      stub: props.stubHandlers,
      description: "AgentCore Gateway target: get_customer_history (read-only)",
      timeout: Duration.seconds(10),
      memorySize: 256,
      environment: { [AGENT_ENV.HISTORY_TABLE]: props.historyTable.tableName },
    });
    // Least privilege: Query on the history table only (no GetItem/Scan/writes, no indexes).
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "HistoryQueryOnly",
        actions: ["dynamodb:Query"],
        resources: [props.historyTable.tableArn],
      }),
    );

    this.gateway = new agentcore.Gateway(this, "Gateway", {
      // Literal name: the construct then scopes the service role's trust policy to this gateway's ARN.
      gatewayName: HistoryGateway.GATEWAY_NAME,
      description: "Risk Monitor: customer history tool (IAM-authorized, agent role only)",
      authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
      protocolConfiguration: new agentcore.McpProtocolConfiguration({
        instructions: "Customer spending history for transaction risk analysis.",
        // Keep 2025-03-26 (used when no MCP-Protocol-Version header is sent) and the MCP TS SDK's latest.
        supportedVersions: [
          agentcore.MCPProtocolVersion.MCP_2025_03_26,
          agentcore.MCPProtocolVersion.MCP_2025_06_18,
          agentcore.MCPProtocolVersion.MCP_2025_11_25,
        ],
      }),
      // No DEBUG exception level: error details stay out of tool results.
    });

    // Default credential provider = GATEWAY_IAM_ROLE; the construct grants the gateway role
    // lambda:InvokeFunction on this function only.
    this.target = this.gateway.addLambdaTarget("Target", {
      gatewayTargetName: HistoryGateway.TARGET_NAME,
      description: "get_customer_history over the DynamoDB history table",
      lambdaFunction: this.fn,
      toolSchema: agentcore.ToolSchema.fromInline([HISTORY_TOOL_DEFINITION]),
    });

    new CfnOutput(this, "Url", { value: this.url, description: "AgentCore Gateway MCP endpoint for customer history" });
  }

  /** MCP endpoint URL (CloudFormation GatewayUrl attribute). */
  get url(): string {
    return this.gateway.gatewayUrl!;
  }

  /** bedrock-agentcore:InvokeGateway on this gateway only. */
  grantInvoke(grantee: iam.IGrantable): iam.Grant {
    return this.gateway.grantInvoke(grantee);
  }
}
