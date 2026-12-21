import { describe, expect, it } from "vitest";
import { Match } from "aws-cdk-lib/assertions";
import { CustomerHistoryInputSchema, HISTORY_TOOL_NAME } from "@risk-monitor/contracts";
import { HISTORY_TOOL_DEFINITION, HistoryGateway } from "../lib/history-gateway.js";
import { actionsOf, statementsForRole, synthApp } from "./helpers.js";

const { template } = synthApp();
const logicalId = (type: string) => Object.keys(template.findResources(type))[0]!;

describe("AgentCore Gateway for customer history", () => {
  it("is an MCP gateway with AWS_IAM inbound auth (no JWT/Cognito surface)", () => {
    template.resourceCountIs("AWS::BedrockAgentCore::Gateway", 1);
    template.hasResourceProperties("AWS::BedrockAgentCore::Gateway", {
      Name: HistoryGateway.GATEWAY_NAME,
      AuthorizerType: "AWS_IAM",
      AuthorizerConfiguration: Match.absent(),
      ProtocolType: "MCP",
      ExceptionLevel: Match.absent(),
      ProtocolConfiguration: { Mcp: Match.objectLike({ SupportedVersions: Match.arrayWith(["2025-03-26", "2025-11-25"]) }) },
    });
    // The construct's default (Cognito M2M) authorizer is not used: no Cognito resources under the gateway.
    const res = template.toJSON().Resources as Record<string, { Type: string }>;
    const gwCognito = Object.entries(res).filter(([k, v]) => k.startsWith("HistoryGateway") && v.Type.startsWith("AWS::Cognito::"));
    expect(gwCognito).toEqual([]);
  });

  it("has one Lambda target using the gateway role and the history tool schema", () => {
    template.resourceCountIs("AWS::BedrockAgentCore::GatewayTarget", 1);
    template.hasResourceProperties("AWS::BedrockAgentCore::GatewayTarget", {
      Name: HistoryGateway.TARGET_NAME,
      CredentialProviderConfigurations: [{ CredentialProviderType: "GATEWAY_IAM_ROLE" }],
      TargetConfiguration: {
        Mcp: {
          Lambda: {
            LambdaArn: { "Fn::GetAtt": [Match.stringLikeRegexp("^HistoryGatewayHistoryToolFn"), "Arn"] },
            ToolSchema: { InlinePayload: [Match.objectLike({ Name: HISTORY_TOOL_NAME })] },
          },
        },
      },
    });
  });

  it("tool schema mirrors the contract input schema", () => {
    const props = Object.keys(HISTORY_TOOL_DEFINITION.inputSchema.properties ?? {}).sort();
    expect(props).toEqual(Object.keys(CustomerHistoryInputSchema.shape).sort());
    const required = Object.entries(CustomerHistoryInputSchema.shape)
      .filter(([, s]) => !s.safeParse(undefined).success)
      .map(([k]) => k)
      .sort();
    expect([...(HISTORY_TOOL_DEFINITION.inputSchema.required ?? [])].sort()).toEqual(required);
  });

  it("agent runtime may invoke only this gateway, and gets HISTORY_MODE=gateway + the URL", () => {
    const stmts = statementsForRole(template, "AgentRuntimeExecutionRole").filter((s) =>
      actionsOf(s).some((a) => a.startsWith("bedrock-agentcore:") && a.includes("Gateway")),
    );
    expect(stmts).toHaveLength(1);
    expect(actionsOf(stmts[0]!)).toEqual(["bedrock-agentcore:InvokeGateway"]);
    expect(stmts[0]!.Resource).toEqual({ "Fn::GetAtt": [logicalId("AWS::BedrockAgentCore::Gateway"), "GatewayArn"] });
    template.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      EnvironmentVariables: Match.objectLike({
        HISTORY_MODE: "gateway",
        HISTORY_GATEWAY_URL: { "Fn::GetAtt": [logicalId("AWS::BedrockAgentCore::Gateway"), "GatewayUrl"] },
      }),
    });
  });

  it("target Lambda can only Query the history table", () => {
    const stmts = statementsForRole(template, "HistoryGatewayHistoryToolFnServiceRole");
    const ddb = stmts.filter((s) => actionsOf(s).some((a) => a.startsWith("dynamodb:")));
    expect(ddb).toHaveLength(1);
    expect(actionsOf(ddb[0]!)).toEqual(["dynamodb:Query"]);
    const historyTable = Object.keys(template.findResources("AWS::DynamoDB::Table")).find((k) => k.startsWith("HistoryTable"));
    expect(ddb[0]!.Resource).toEqual({ "Fn::GetAtt": [historyTable, "Arn"] });
    // Nothing else beyond X-Ray tracing.
    for (const s of stmts.filter((x) => x !== ddb[0])) {
      for (const a of actionsOf(s)) expect(a).toMatch(/^xray:/);
    }
  });

  it("gateway role can only invoke the target Lambda", () => {
    const stmts = statementsForRole(template, "HistoryGatewayServiceRole");
    expect(stmts.flatMap(actionsOf)).toEqual(["lambda:InvokeFunction"]);
    expect(JSON.stringify(stmts[0]!.Resource)).toMatch(/HistoryGatewayHistoryToolFn/);
    template.hasResourceProperties("AWS::IAM::Role", {
      Description: Match.stringLikeRegexp("AgentCore Gateway risk-monitor-history"),
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: "bedrock-agentcore.amazonaws.com" },
            Condition: Match.objectLike({ StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } } }),
          }),
        ],
      },
    });
  });

  it("-c historyMode=embedded: no gateway, agent keeps the embedded MCP server", () => {
    const { template: t } = synthApp({ historyMode: "embedded" });
    t.resourceCountIs("AWS::BedrockAgentCore::Gateway", 0);
    t.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      EnvironmentVariables: Match.objectLike({ MCP_EMBEDDED: "true", HISTORY_MODE: Match.absent() }),
    });
    expect(statementsForRole(t, "AgentRuntimeExecutionRole").flatMap(actionsOf)).not.toContain("bedrock-agentcore:InvokeGateway");
  });

  it("walking skeleton (fullStack=false) has no gateway", () => {
    synthApp({ fullStack: false }).template.resourceCountIs("AWS::BedrockAgentCore::Gateway", 0);
  });

  it("rejects an unknown historyMode", () => {
    expect(() => synthApp({ historyMode: "lambda" })).toThrow(/historyMode/);
  });
});
