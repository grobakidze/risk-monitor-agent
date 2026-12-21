import { describe, expect, it } from "vitest";
import { Match } from "aws-cdk-lib/assertions";
import { loadTenants } from "../lib/config.js";
import { REQUIRED_SCOPE } from "../lib/risk-monitor-stack.js";
import { actionsOf, statementsForRole, synthApp } from "./helpers.js";

const tenants = loadTenants();

describe("API Gateway", () => {
  const { template } = synthApp();

  it("POST /v1/analyze uses the Cognito authorizer and requires the analyze scope", () => {
    template.resourceCountIs("AWS::ApiGateway::Authorizer", 1);
    template.hasResourceProperties("AWS::ApiGateway::Authorizer", { Type: "COGNITO_USER_POOLS" });
    template.hasResourceProperties("AWS::ApiGateway::Method", {
      HttpMethod: "POST",
      AuthorizationType: "COGNITO_USER_POOLS",
      AuthorizationScopes: [REQUIRED_SCOPE],
      AuthorizerId: Match.anyValue(),
      Integration: Match.objectLike({ Type: "AWS_PROXY", TimeoutInMillis: 29000 }),
    });
    expect(REQUIRED_SCOPE).toBe("risk-monitor/analyze");
  });

  it("integration timeout comes from -c apiTimeoutMs", () => {
    const { template: t } = synthApp({ apiTimeoutMs: 60000 });
    t.hasResourceProperties("AWS::ApiGateway::Method", {
      Integration: Match.objectLike({ TimeoutInMillis: 60000 }),
    });
  });

  it("stage has throttling and access logs", () => {
    template.hasResourceProperties("AWS::ApiGateway::Stage", {
      AccessLogSetting: Match.objectLike({ DestinationArn: Match.anyValue() }),
      MethodSettings: Match.arrayWith([
        Match.objectLike({ ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 }),
      ]),
    });
  });

  it("adapter and fallback can invoke only the runtime + its endpoints and read tenants", () => {
    const { template: withUrl } = synthApp({ functionUrl: true });
    for (const prefix of ["AdapterFnServiceRole", "FunctionUrlFnServiceRole"]) {
      const st = statementsForRole(withUrl, prefix);
      const invoke = st.find((s) => actionsOf(s).includes("bedrock-agentcore:InvokeAgentRuntime"));
      expect(invoke, prefix).toBeDefined();
      const res = JSON.stringify(invoke!.Resource);
      expect(res).toContain("AgentRuntimeArn");
      expect(res).toContain("AgentRuntimeEndpointArn");
      expect(res).not.toContain('"*"');
      const ddb = st.filter((s) => actionsOf(s).some((a) => a.startsWith("dynamodb:")));
      expect(JSON.stringify(ddb.map((s) => s.Resource))).toContain("TenantsTable");
      expect(JSON.stringify(ddb.map((s) => s.Resource))).not.toContain("ResultsTable");
      for (const s of ddb) expect(actionsOf(s).some((a) => /Put|Update|Delete|Write/.test(a))).toBe(false);
    }
  });

  it("Function URL fallback is off by default: only the webhook receiver has a URL", () => {
    template.resourceCountIs("AWS::Lambda::Url", 1);
    expect(Object.keys(template.findOutputs("FunctionUrl"))).toHaveLength(0);
  });

  it("Function URL fallback (-c functionUrl=true): auth NONE, 120s timeout, ARM64 Node 22", () => {
    const { template: withUrl } = synthApp({ functionUrl: true });
    withUrl.hasResourceProperties("AWS::Lambda::Url", { AuthType: "NONE" });
    withUrl.hasResourceProperties("AWS::Lambda::Function", {
      Timeout: 120,
      Architectures: ["arm64"],
      Runtime: "nodejs22.x",
      Environment: { Variables: Match.objectLike({ INVOKE_MODE: "agentcore", TENANTS_SOURCE: "dynamodb" }) },
    });
  });
});

describe("Cognito", () => {
  const { template } = synthApp();
  it("one client-credentials app client (with secret) per tenant", () => {
    // Plus one public console client (see console.test.ts).
    const machine = template.findResources("AWS::Cognito::UserPoolClient", {
      Properties: { AllowedOAuthFlows: ["client_credentials"] },
    });
    expect(Object.keys(machine)).toHaveLength(tenants.length);
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      GenerateSecret: true,
      AllowedOAuthFlows: ["client_credentials"],
    });
    template.hasResourceProperties("AWS::Cognito::UserPoolResourceServer", {
      Identifier: "risk-monitor",
      Scopes: [Match.objectLike({ ScopeName: "analyze" })],
    });
  });

  it("seeds one tenant profile per tenant with the real client id", () => {
    template.resourceCountIs("Custom::AWS", tenants.length);
  });
});

describe("EventBridge webhooks", () => {
  const { template } = synthApp();

  it("one Rule, Connection and ApiDestination per tenant", () => {
    template.resourceCountIs("AWS::Events::Rule", tenants.length);
    template.resourceCountIs("AWS::Events::Connection", tenants.length);
    template.resourceCountIs("AWS::Events::ApiDestination", tenants.length);
  });

  it.each(tenants.map((t) => t.tenant_id))("rule for %s filters on source, detail-type and tenant", (id) => {
    template.hasResourceProperties("AWS::Events::Rule", {
      EventPattern: {
        source: ["risk-monitor"],
        "detail-type": ["RiskDetected"],
        detail: { tenant_id: [id] },
      },
      Targets: [
        Match.objectLike({
          InputPath: "$.detail",
          RetryPolicy: { MaximumEventAgeInSeconds: 86400, MaximumRetryAttempts: 185 },
          DeadLetterConfig: Match.objectLike({ Arn: Match.anyValue() }),
        }),
      ],
    });
  });

  it("connections use an x-api-key header", () => {
    template.hasResourceProperties("AWS::Events::Connection", {
      AuthorizationType: "API_KEY",
      AuthParameters: { ApiKeyAuthParameters: Match.objectLike({ ApiKeyName: "x-api-key" }) },
    });
  });

  it("alarms on EventPublishFailed, ScreenerMiss, Degraded and DLQ depth", () => {
    template.resourceCountIs("AWS::CloudWatch::Alarm", 4);
    for (const m of ["EventPublishFailed", "ScreenerMiss", "Degraded"]) {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmName: `risk-monitor-${m}` });
    }
  });
});

describe("tables", () => {
  const { template } = synthApp();
  it("pk/sk string keys, on-demand; PITR on results", () => {
    template.resourceCountIs("AWS::DynamoDB::Table", 4);
    template.allResourcesProperties("AWS::DynamoDB::Table", {
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
    });
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
  });
});

describe("mock webhook receiver auth", () => {
  const { template } = synthApp();
  const tenants = loadTenants().map((t) => t.tenant_id);

  it("one named webhook key secret per tenant, shared by the Connection and the receiver", () => {
    for (const t of tenants) {
      template.hasResourceProperties("AWS::SecretsManager::Secret", {
        Name: `risk-monitor/webhook-key/${t}`,
      });
    }
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: { Variables: Match.objectLike({ WEBHOOK_KEY_SECRETS: Match.anyValue() }) },
    });
    const st = statementsForRole(template, "MockReceiverFn");
    expect(st.some((s) => actionsOf(s).includes("secretsmanager:GetSecretValue"))).toBe(true);
  });
});
