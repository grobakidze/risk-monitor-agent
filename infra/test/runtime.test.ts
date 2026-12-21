import { describe, expect, it } from "vitest";
import { Match } from "aws-cdk-lib/assertions";
import { AGENT_IMAGE_EXCLUDES } from "../lib/agent-runtime.js";
import { loadRelease, parseModelId } from "../lib/config.js";
import { actionsOf, statementsForRole, synthApp } from "./helpers.js";

const RUNTIME_ROLE = "AgentRuntimeExecutionRole";

describe("AgentCore runtime execution role (least privilege)", () => {
  const { template } = synthApp();
  const statements = statementsForRole(template, RUNTIME_ROLE);

  it("has no wildcard actions at all", () => {
    for (const s of statements) {
      for (const a of actionsOf(s)) {
        expect(a, `statement ${s.Sid}`).not.toBe("*");
        expect(a, `statement ${s.Sid}`).not.toMatch(/^(bedrock|dynamodb|events|bedrock-agentcore):\*$/);
        expect(a).not.toMatch(/^(bedrock|dynamodb):.*\*/); // e.g. bedrock:Invoke*, dynamodb:*Item
      }
    }
  });

  it("never grants Bedrock or DynamoDB on Resource '*'", () => {
    for (const s of statements) {
      const scoped = actionsOf(s).some((a) => a.startsWith("bedrock:") || a.startsWith("dynamodb:"));
      if (!scoped) continue;
      const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
      expect(resources, `statement ${s.Sid}`).not.toContain("*");
    }
  });

  it("can invoke only the configured inference profiles / models", () => {
    const invoke = statements.filter((s) => actionsOf(s).includes("bedrock:InvokeModel"));
    const json = JSON.stringify(invoke);
    // Models come from config/defaults.json: screen = in-region foundation model, review = EU profile.
    expect(json).toContain("foundation-model/amazon.nova-pro-v1:0");
    expect(json).toContain("inference-profile/eu.anthropic.claude-sonnet-4-6");
    expect(json).toContain("foundation-model/anthropic.claude-sonnet-4-6");
    expect(json).not.toMatch(/foundation-model\/\*/);
  });

  it("DynamoDB access is limited to the results and history tables, without Scan/Delete", () => {
    const ddb = statements.filter((s) => actionsOf(s).some((a) => a.startsWith("dynamodb:")));
    expect(ddb).toHaveLength(1);
    const actions = actionsOf(ddb[0]!);
    expect(actions).not.toContain("dynamodb:Scan");
    expect(actions).not.toContain("dynamodb:DeleteItem");
    const res = JSON.stringify(ddb[0]!.Resource);
    expect(res).toContain("ResultsTable");
    expect(res).toContain("HistoryTable");
    expect(res).not.toContain("TenantsTable");
    expect(res).not.toContain("ReceivedTable");
  });

  it("grants ApplyGuardrail and PutEvents on specific resources", () => {
    const guard = statements.find((s) => actionsOf(s).includes("bedrock:ApplyGuardrail"));
    expect(JSON.stringify(guard?.Resource)).toContain("RiskGuardrail");
    const put = statements.find((s) => actionsOf(s).includes("events:PutEvents"));
    expect(JSON.stringify(put?.Resource)).toContain("RiskEventBus");
  });

  it("uses IAM inbound auth (no JWT authorizer) and passes the agent env contract", () => {
    template.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      AuthorizerConfiguration: Match.absent(),
      EnvironmentVariables: Match.objectLike({
        LLM_PROVIDER: "bedrock",
        EVENTS_MODE: "eventbridge",
        MCP_EMBEDDED: "true",
        SCREEN_MODEL_ID: "amazon.nova-pro-v1:0",
        REVIEW_MODEL_ID: "eu.anthropic.claude-sonnet-4-6",
        EVENT_BUS_NAME: Match.anyValue(),
        RESULTS_TABLE: Match.anyValue(),
        HISTORY_TABLE: Match.anyValue(),
        GUARDRAIL_ID: Match.anyValue(),
        GUARDRAIL_VERSION: Match.anyValue(),
      }),
    });
  });
});

describe("release pinning from config/release.json", () => {
  it("pins both endpoints to the versions in release.json by default", () => {
    const { app, template } = synthApp();
    const release = loadRelease(app.node);
    template.hasResourceProperties("AWS::BedrockAgentCore::RuntimeEndpoint", {
      Name: "stable",
      AgentRuntimeVersion: release.stable,
    });
    if (release.canary !== "latest") {
      template.hasResourceProperties("AWS::BedrockAgentCore::RuntimeEndpoint", {
        Name: "canary",
        AgentRuntimeVersion: release.canary,
      });
    }
    template.resourceCountIs("AWS::BedrockAgentCore::RuntimeEndpoint", 2);
  });

  it("canary=latest follows the runtime's newest version; stable stays pinned", () => {
    const { template } = synthApp({ canaryVersion: "latest", stableVersion: "3" });
    template.hasResourceProperties("AWS::BedrockAgentCore::RuntimeEndpoint", {
      Name: "canary",
      AgentRuntimeVersion: { "Fn::GetAtt": [Match.stringLikeRegexp("AgentRuntime"), "AgentRuntimeVersion"] },
    });
    template.hasResourceProperties("AWS::BedrockAgentCore::RuntimeEndpoint", {
      Name: "stable",
      AgentRuntimeVersion: "3",
    });
  });

  it("rejects stable=latest and non-numeric versions", () => {
    expect(() => synthApp({ stableVersion: "latest" })).toThrow(/stable must be a pinned/);
    expect(() => synthApp({ canaryVersion: "v2" })).toThrow(/canary must be/);
  });

  it("keeps release.json out of the agent image build context (promote/rollback must not rebuild)", () => {
    expect(AGENT_IMAGE_EXCLUDES).toContain("config/release.json");
  });
});

describe("walking skeleton mode", () => {
  it("fullStack=false deploys only the runtime, endpoints and role", () => {
    const { template } = synthApp({ fullStack: false });
    template.resourceCountIs("AWS::BedrockAgentCore::Runtime", 1);
    template.resourceCountIs("AWS::BedrockAgentCore::RuntimeEndpoint", 2);
    template.resourceCountIs("AWS::DynamoDB::Table", 0);
    template.resourceCountIs("AWS::Lambda::Function", 0);
    template.resourceCountIs("AWS::ApiGateway::RestApi", 0);
    template.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      EnvironmentVariables: Match.objectLike({ EVENTS_MODE: "disabled" }),
    });
    template.hasOutput("RuntimeArn", {});
    template.hasOutput("StableEndpointName", { Value: "stable" });
    template.hasOutput("CanaryEndpointName", { Value: "canary" });
  });
});

describe("model id parsing", () => {
  it("splits geo inference profiles from foundation models", () => {
    expect(parseModelId("us.anthropic.claude-opus-5-5")).toEqual({
      profileId: "us.anthropic.claude-opus-5-5",
      foundationModelId: "anthropic.claude-opus-5-5",
      isGlobal: false,
    });
    expect(parseModelId("global.anthropic.x").isGlobal).toBe(true);
    expect(parseModelId("anthropic.claude-opus-5-5").profileId).toBeUndefined();
  });
});
