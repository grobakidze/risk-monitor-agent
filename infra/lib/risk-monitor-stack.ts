/**
 * RiskMonitorStack: the application.
 *
 *   fullStack=false  walking skeleton: AgentCore runtime + stable/canary endpoints + execution role
 *   fullStack=true   + DynamoDB, Guardrail, Cognito, API Gateway + adapter, Function URL fallback,
 *                    EventBridge (bus, per-tenant connection/destination/rule, DLQ), mock receiver, alarms
 */
import { createHash } from "node:crypto";
import path from "node:path";
import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as cr from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import {
  AGENT_ENV,
  API_ENV,
  EVENT_DETAIL_TYPE,
  EVENT_SOURCE,
  keys,
  type TenantProfile,
} from "@risk-monitor/contracts";
import { AgentRuntime } from "./agent-runtime.js";
import { ENDPOINTS, REPO_ROOT, pascal, type InfraConfig } from "./config.js";
import { ConsoleHosting } from "./console-hosting.js";
import { HANDLER_ENTRIES, createHandler } from "./handlers.js";
import { HistoryGateway } from "./history-gateway.js";

export interface RiskMonitorStackProps extends StackProps {
  config: InfraConfig;
}

/** Metrics the agent emits via EMF (namespace RiskMonitor, dimensions [TenantId, PromptVersion]). */
export const METRICS_NAMESPACE = "RiskMonitor";
export const ALARMED_METRICS = ["EventPublishFailed", "ScreenerMiss", "Degraded"] as const;

const RESOURCE_SERVER_ID = "risk-monitor";
const ANALYZE_SCOPE = "analyze";
export const REQUIRED_SCOPE = `${RESOURCE_SERVER_ID}/${ANALYZE_SCOPE}`;
/** Per-tenant webhook keys live at `${WEBHOOK_KEY_SECRET_PREFIX}<tenant_id>`; the CI role may read them for evals. */
export const WEBHOOK_KEY_SECRET_PREFIX = "risk-monitor/webhook-key/";

export class RiskMonitorStack extends Stack {
  readonly agent: AgentRuntime;

  constructor(scope: Construct, id: string, props: RiskMonitorStackProps) {
    super(scope, id, props);
    const cfg = props.config;

    /* -------------------------------------------------------------- */
    /* Data + guardrail + bus (full stack only)                        */
    /* -------------------------------------------------------------- */
    const full = cfg.fullStack ? this.createDataPlane() : undefined;

    /* -------------------------------------------------------------- */
    /* AgentCore runtime                                               */
    /* -------------------------------------------------------------- */
    const agentEnv: Record<string, string> = {
      [AGENT_ENV.LLM_PROVIDER]: "bedrock",
      [AGENT_ENV.SCREEN_MODEL_ID]: cfg.screenModelId,
      [AGENT_ENV.REVIEW_MODEL_ID]: cfg.reviewModelId,
      [AGENT_ENV.MCP_EMBEDDED]: "true",
      [AGENT_ENV.LOG_LEVEL]: "info",
      [AGENT_ENV.EVENTS_MODE]: full ? "eventbridge" : "disabled",
    };
    if (full) {
      Object.assign(agentEnv, {
        [AGENT_ENV.EVENT_BUS_NAME]: full.bus.eventBusName,
        [AGENT_ENV.RESULTS_TABLE]: full.results.tableName,
        [AGENT_ENV.HISTORY_TABLE]: full.history.tableName,
        [AGENT_ENV.GUARDRAIL_ID]: full.guardrail.attrGuardrailId,
        [AGENT_ENV.GUARDRAIL_VERSION]: full.guardrailVersion.attrVersion,
      });
    }
    // Customer history via AgentCore Gateway (lib/history-gateway.ts); `-c historyMode=embedded` falls back.
    const historyGateway =
      full && cfg.historyMode === "gateway"
        ? new HistoryGateway(this, "HistoryGateway", { historyTable: full.history, stubHandlers: cfg.stubHandlers })
        : undefined;
    if (historyGateway) {
      agentEnv[AGENT_ENV.HISTORY_MODE] = "gateway";
      agentEnv[AGENT_ENV.HISTORY_GATEWAY_URL] = historyGateway.url;
    }

    this.agent = new AgentRuntime(this, "Agent", {
      agentImage: cfg.agentImage,
      release: cfg.release,
      modelIds: [cfg.screenModelId, cfg.reviewModelId],
      environment: agentEnv,
      tracing: cfg.tracing,
    });
    const runtimeRole = this.agent.role;
    historyGateway?.grantInvoke(runtimeRole);

    if (full) {
      runtimeRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          sid: "ApplyGuardrail",
          actions: ["bedrock:ApplyGuardrail"],
          resources: [full.guardrail.attrGuardrailArn],
        }),
      );
      runtimeRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          sid: "PublishRiskEvents",
          actions: ["events:PutEvents"],
          resources: [full.bus.eventBusArn],
        }),
      );
      runtimeRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          sid: "ResultsAndHistoryReadWrite",
          // Explicit actions: no Scan, no DeleteItem, no table admin.
          actions: [
            "dynamodb:GetItem",
            "dynamodb:BatchGetItem",
            "dynamodb:Query",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
            "dynamodb:BatchWriteItem",
          ],
          resources: [full.results.tableArn, full.history.tableArn],
        }),
      );
      this.createEdge(cfg, full);
    }

    /* -------------------------------------------------------------- */
    /* Outputs                                                         */
    /* -------------------------------------------------------------- */
    new CfnOutput(this, "Region", { value: Aws.REGION });
    new CfnOutput(this, "RuntimeArn", { value: this.agent.runtime.agentRuntimeArn });
    new CfnOutput(this, "RuntimeId", { value: this.agent.runtime.agentRuntimeId });
    new CfnOutput(this, "RuntimeLatestVersion", {
      value: this.agent.runtime.agentRuntimeVersion ?? "unknown",
      description: "Newest runtime version (what canary serves when canary=latest). Promote copies this to stable.",
    });
    new CfnOutput(this, "StableEndpointName", { value: ENDPOINTS.stable });
    new CfnOutput(this, "StableVersion", { value: this.agent.stable.agentRuntimeVersion });
    new CfnOutput(this, "CanaryEndpointName", { value: ENDPOINTS.canary });
    new CfnOutput(this, "CanaryVersion", { value: this.agent.canaryVersion });
    new CfnOutput(this, "AgentImage", { value: cfg.agentImage });
  }

  /* ================================================================ */
  /* Data plane                                                        */
  /* ================================================================ */
  private createDataPlane() {
    const table = (id: string, extra: Partial<dynamodb.TableProps> = {}) =>
      new dynamodb.Table(this, id, {
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        // Demo environment: tear down cleanly. Production would RETAIN results.
        removalPolicy: RemovalPolicy.DESTROY,
        ...extra,
      });

    const tenants = table("TenantsTable");
    const results = table("ResultsTable", {
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });
    const history = table("HistoryTable");
    const received = table("ReceivedTable", { timeToLiveAttribute: "expires_at" });

    /* Guardrail: prompt-attack on input + standard content filters. */
    const contentFilters: bedrock.CfnGuardrail.ContentFilterConfigProperty[] = [
      { type: "PROMPT_ATTACK", inputStrength: "HIGH", outputStrength: "NONE" },
      { type: "HATE", inputStrength: "MEDIUM", outputStrength: "MEDIUM" },
      { type: "INSULTS", inputStrength: "MEDIUM", outputStrength: "MEDIUM" },
      { type: "SEXUAL", inputStrength: "HIGH", outputStrength: "HIGH" },
      { type: "VIOLENCE", inputStrength: "MEDIUM", outputStrength: "MEDIUM" },
      // Fraud analysis discusses misconduct by nature: keep this low and input-only to avoid false blocks.
      { type: "MISCONDUCT", inputStrength: "LOW", outputStrength: "NONE" },
    ];
    const guardrail = new bedrock.CfnGuardrail(this, "RiskGuardrail", {
      name: "risk-monitor-guardrail",
      description: "Risk Monitor: prompt-attack + content filters on transaction text",
      blockedInputMessaging: "Input blocked by the Risk Monitor guardrail.",
      blockedOutputsMessaging: "Output blocked by the Risk Monitor guardrail.",
      contentPolicyConfig: { filtersConfig: contentFilters },
    });
    // A version snapshots the DRAFT. The description carries a config hash, so a filter change produces a
    // new version resource. Description is a replacement property of AWS::Bedrock::GuardrailVersion.
    const guardrailHash = createHash("sha256").update(JSON.stringify(contentFilters)).digest("hex").slice(0, 12);
    const guardrailVersion = new bedrock.CfnGuardrailVersion(this, "RiskGuardrailVersion", {
      guardrailIdentifier: guardrail.attrGuardrailId,
      description: `config ${guardrailHash}`,
    });

    const bus = new events.EventBus(this, "RiskEventBus", { eventBusName: "risk-monitor" });
    const dlq = new sqs.Queue(this, "WebhookDlq", {
      queueName: "risk-monitor-webhook-dlq",
      retentionPeriod: Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    return { tenants, results, history, received, guardrail, guardrailVersion, bus, dlq };
  }

  /* ================================================================ */
  /* Edge: Cognito, API, Lambdas, webhooks, alarms                     */
  /* ================================================================ */
  private createEdge(cfg: InfraConfig, d: ReturnType<RiskMonitorStack["createDataPlane"]>) {
    const runtime = this.agent.runtime;

    /* ---------------- Cognito: one machine client per tenant ---------------- */
    const userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: "risk-monitor",
      selfSignUpEnabled: false,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const scope = new cognito.ResourceServerScope({
      scopeName: ANALYZE_SCOPE,
      scopeDescription: "Call POST /v1/analyze",
    });
    const resourceServer = userPool.addResourceServer("ResourceServer", {
      identifier: RESOURCE_SERVER_ID,
      scopes: [scope],
    });
    const domain = userPool.addDomain("Domain", {
      cognitoDomain: { domainPrefix: cfg.cognitoDomainPrefix ?? `risk-monitor-${Aws.ACCOUNT_ID}` },
    });
    const tokenEndpoint = `${domain.baseUrl()}/oauth2/token`;

    const clients = cfg.tenants.map((t) => {
      const client = userPool.addClient(`Client${pascal(t.tenant_id)}`, {
        userPoolClientName: `tenant-${t.tenant_id}`,
        generateSecret: true,
        authFlows: {},
        oAuth: {
          flows: { clientCredentials: true },
          scopes: [cognito.OAuthScope.resourceServer(resourceServer, scope)],
        },
        accessTokenValidity: Duration.hours(1),
        enableTokenRevocation: true,
        preventUserExistenceErrors: true,
      });
      return { tenant: t, client };
    });
    const clientIds = clients.map((c) => c.client.userPoolClientId);

    /* ---------------- Seed tenants table with real client ids ---------------- */
    for (const { tenant, client } of clients) {
      const item = tenantItem(tenant, [client.userPoolClientId]);
      const call: cr.AwsSdkCall = {
        service: "DynamoDB",
        action: "putItem",
        parameters: { TableName: d.tenants.tableName, Item: item },
        physicalResourceId: cr.PhysicalResourceId.of(`tenant-${tenant.tenant_id}`),
      };
      new cr.AwsCustomResource(this, `SeedTenant${pascal(tenant.tenant_id)}`, {
        onCreate: call,
        onUpdate: call,
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [d.tenants.tableArn] }),
        ]),
        installLatestAwsSdk: false,
      });
    }

    /* ---------------- Adapter (API Gateway) + Function URL fallback ---------------- */
    const adapterEnv = (budgetMs: number): Record<string, string> => ({
      [API_ENV.INVOKE_MODE]: "agentcore",
      [API_ENV.AGENT_RUNTIME_ARN]: runtime.agentRuntimeArn,
      [API_ENV.TENANTS_SOURCE]: "dynamodb",
      [API_ENV.TENANTS_TABLE]: d.tenants.tableName,
      [API_ENV.COGNITO_USER_POOL_ID]: userPool.userPoolId,
      [API_ENV.COGNITO_CLIENT_IDS]: clientIds.join(","),
      [API_ENV.REQUEST_BUDGET_MS]: String(budgetMs),
    });

    // API Gateway REST: the default integration timeout max is 29s. Higher values need the
    // "Maximum integration timeout" quota increase (Regional/private APIs only). The value comes from
    // -c apiTimeoutMs so the quota can be used once it's approved. The agent budget leaves 4s headroom.
    const apiBudgetMs = Math.max(5_000, cfg.apiTimeoutMs - 4_000);
    const adapter = createHandler(this, "AdapterFn", {
      entry: HANDLER_ENTRIES.apiGateway,
      stub: cfg.stubHandlers,
      description: "POST /v1/analyze adapter (API Gateway, Cognito authorizer)",
      timeout: Duration.millis(cfg.apiTimeoutMs + 1_000),
      environment: adapterEnv(apiBudgetMs),
    });

    // Optional fallback front door (-c functionUrl=true): a Function URL without the 29s API GW cap (120s here).
    // Off by default: it is a public URL outside API Gateway throttling, so one caller could hold the account's
    // small Lambda concurrency pool with long runs. The handler verifies the Cognito token and scope in code.
    const fallback = cfg.functionUrl
      ? createHandler(this, "FunctionUrlFn", {
          entry: HANDLER_ENTRIES.functionUrl,
          stub: cfg.stubHandlers,
          description: "POST /v1/analyze fallback (Function URL, JWT verified in code)",
          timeout: Duration.seconds(120),
          environment: adapterEnv(110_000),
        })
      : undefined;
    const fallbackUrl = fallback?.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.BUFFERED,
    });
    const apiHandlers = fallback ? [adapter, fallback] : [adapter];

    for (const fn of apiHandlers) {
      // Invoke the runtime only through its two named endpoints. AWS does not document whether IAM evaluates
      // the runtime ARN, the endpoint ARN or both when a qualifier is passed, so both are listed.
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: "InvokeAgentRuntimeEndpoints",
          actions: ["bedrock-agentcore:InvokeAgentRuntime"],
          resources: [
            runtime.agentRuntimeArn,
            this.agent.stable.agentRuntimeEndpointArn,
            this.agent.canary.agentRuntimeEndpointArn,
          ],
        }),
      );
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          sid: "ReadTenants",
          actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:Scan"],
          resources: [d.tenants.tableArn],
        }),
      );
    }

    /* ---------------- API Gateway REST ---------------- */
    const accessLogs = new logs.LogGroup(this, "ApiAccessLogs", {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const api = new apigw.RestApi(this, "Api", {
      restApiName: "risk-monitor-api",
      description: "Risk Monitor public API",
      endpointTypes: [apigw.EndpointType.REGIONAL],
      cloudWatchRole: true,
      deployOptions: {
        stageName: "prod",
        throttlingRateLimit: 10,
        throttlingBurstLimit: 20,
        metricsEnabled: true,
        tracingEnabled: true,
        accessLogDestination: new apigw.LogGroupLogDestination(accessLogs),
        accessLogFormat: apigw.AccessLogFormat.jsonWithStandardFields({
          caller: false,
          httpMethod: true,
          ip: true,
          protocol: true,
          requestTime: true,
          resourcePath: true,
          responseLength: true,
          status: true,
          user: false,
        }),
      },
      // Payload limit: API Gateway hard-caps request bodies at 10 MB and has no smaller per-route
      // setting. The 25-transaction cap and a byte limit (payload_too_large) are enforced by the adapter.
    });
    const authorizer = new apigw.CognitoUserPoolsAuthorizer(this, "CognitoAuthorizer", {
      cognitoUserPools: [userPool],
      authorizerName: "risk-monitor-cognito",
    });
    api.root
      .addResource("v1")
      .addResource("analyze")
      .addMethod(
        "POST",
        new apigw.LambdaIntegration(adapter, {
          proxy: true,
          timeout: Duration.millis(cfg.apiTimeoutMs),
        }),
        {
          authorizer,
          authorizationType: apigw.AuthorizationType.COGNITO,
          // Access tokens from the client-credentials flow carry this scope.
          authorizationScopes: [REQUIRED_SCOPE],
        },
      );

    /* ---------------- Hosted operator console (S3 + CloudFront + Cognito user sign-in) ---------------- */
    new ConsoleHosting(this, "Console", {
      userPool,
      domain,
      resourceServer,
      scope,
      api,
      analyzePath: "/v1/analyze",
      tenants: cfg.tenants,
      apiHandlers,
      assetDir: path.join(REPO_ROOT, "packages", "console", "dist"),
    });

    /* ---------------- Per-tenant webhook keys ---------------- */
    // One secret per tenant: the EventBridge Connection sends it as x-api-key and the receiver checks it.
    // Stable names (risk-monitor/webhook-key/<tenant>) so the CI eval can read them without stack outputs.
    const webhookKeys = new Map<string, secretsmanager.Secret>();
    for (const { tenant } of clients) {
      webhookKeys.set(
        tenant.tenant_id,
        new secretsmanager.Secret(this, `WebhookKey${pascal(tenant.tenant_id)}`, {
          secretName: `${WEBHOOK_KEY_SECRET_PREFIX}${tenant.tenant_id}`,
          description: `x-api-key sent to ${tenant.tenant_id}'s webhook`,
          generateSecretString: { passwordLength: 40, excludePunctuation: true },
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      );
    }

    /* ---------------- Mock webhook receiver ---------------- */
    const receiver = createHandler(this, "MockReceiverFn", {
      entry: HANDLER_ENTRIES.mockWebhook,
      stub: cfg.stubHandlers,
      description: "Mock tenant webhook receiver (POST stores, GET ?tenant_id= lists)",
      timeout: Duration.seconds(10),
      memorySize: 256,
      environment: {
        RECEIVED_TABLE: d.received.tableName,
        // Every tenant route requires that tenant's key (deliveries from EventBridge and eval reads).
        WEBHOOK_KEY_SECRETS: Stack.of(this).toJsonString(
          Object.fromEntries([...webhookKeys].map(([t, s]) => [t, s.secretArn])),
        ),
      },
    });
    d.received.grantReadWriteData(receiver);
    for (const s of webhookKeys.values()) s.grantRead(receiver);
    const receiverUrl = receiver.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    /* ---------------- EventBridge: per-tenant connection / destination / rule ---------------- */
    for (const { tenant } of clients) {
      const n = pascal(tenant.tenant_id);
      const apiKey = webhookKeys.get(tenant.tenant_id)!;
      const connection = new events.Connection(this, `WebhookConnection${n}`, {
        description: `Webhook auth for ${tenant.tenant_id}`,
        authorization: events.Authorization.apiKey("x-api-key", SecretValue.secretsManager(apiKey.secretArn)),
      });
      const destination = new events.ApiDestination(this, `WebhookDestination${n}`, {
        description: `Webhook for ${tenant.tenant_id}`,
        connection,
        // Demo: every tenant points at the mock receiver; a real tenant brings its own HTTPS URL.
        endpoint: `${receiverUrl.url}webhook/${tenant.tenant_id}`,
        httpMethod: events.HttpMethod.POST,
        rateLimitPerSecond: 10,
      });
      new events.Rule(this, `RiskDetectedRule${n}`, {
        eventBus: d.bus,
        description: `RiskDetected -> ${tenant.tenant_id} webhook`,
        eventPattern: {
          source: [EVENT_SOURCE],
          detailType: [EVENT_DETAIL_TYPE],
          detail: { tenant_id: [tenant.tenant_id] },
        },
        targets: [
          new targets.ApiDestination(destination, {
            // Webhook body = RiskDetectedEvent (the event's detail).
            event: events.RuleTargetInput.fromEventPath("$.detail"),
            retryAttempts: 185, // EventBridge maximum
            maxEventAge: Duration.hours(24), // EventBridge maximum
            deadLetterQueue: d.dlq,
          }),
        ],
      });
    }

    /* ---------------- Alarms ---------------- */
    const topic = new sns.Topic(this, "AlarmTopic", { displayName: "Risk Monitor alarms" });
    if (cfg.alarmEmail) topic.addSubscription(new subs.EmailSubscription(cfg.alarmEmail));

    for (const metricName of ALARMED_METRICS) {
      // Metrics Insights query: aggregates across all TenantId/PromptVersion combinations without
      // knowing them up front. Deployed and working in eu-west-2.
      new cloudwatch.CfnAlarm(this, `${metricName}Alarm`, {
        alarmName: `risk-monitor-${metricName}`,
        alarmDescription: `${metricName} > 0 across tenants/prompt versions (EMF, namespace ${METRICS_NAMESPACE})`,
        comparisonOperator: "GreaterThanOrEqualToThreshold",
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        treatMissingData: "notBreaching",
        alarmActions: [topic.topicArn],
        metrics: [
          {
            id: "q1",
            expression: `SELECT SUM(${metricName}) FROM SCHEMA(${METRICS_NAMESPACE}, PromptVersion, TenantId)`,
            period: 300,
            returnData: true,
          },
        ],
      });
    }
    const dlqAlarm = new cloudwatch.Alarm(this, "WebhookDlqDepthAlarm", {
      alarmName: "risk-monitor-webhook-dlq-depth",
      alarmDescription: "Webhook deliveries exhausted retries (24h) and landed in the DLQ",
      metric: d.dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dlqAlarm.addAlarmAction(new cwActions.SnsAction(topic));

    /* ---------------- Outputs ---------------- */
    new CfnOutput(this, "ApiUrl", { value: api.urlForPath("/v1/analyze") });
    if (fallbackUrl) new CfnOutput(this, "FunctionUrl", { value: fallbackUrl.url });
    new CfnOutput(this, "TokenEndpoint", { value: tokenEndpoint });
    new CfnOutput(this, "UserPoolId", { value: userPool.userPoolId });
    new CfnOutput(this, "MockReceiverUrl", { value: receiverUrl.url });
    new CfnOutput(this, "EventBusName", { value: d.bus.eventBusName });
    new CfnOutput(this, "WebhookDlqUrl", { value: d.dlq.queueUrl });
    new CfnOutput(this, "GuardrailId", { value: d.guardrail.attrGuardrailId });
    new CfnOutput(this, "GuardrailVersion", { value: d.guardrailVersion.attrVersion });
    for (const { tenant, client } of clients) {
      new CfnOutput(this, `ClientId${pascal(tenant.tenant_id)}`, {
        value: client.userPoolClientId,
        description: `Cognito app client for tenant ${tenant.tenant_id} (secret: aws cognito-idp describe-user-pool-client)`,
      });
    }
    // Machine-readable tenant -> client id map for the eval gate.
    new CfnOutput(this, "TenantClients", {
      value: Stack.of(this).toJsonString(
        Object.fromEntries(clients.map(({ tenant, client }) => [tenant.tenant_id, client.userPoolClientId])),
      ),
    });
  }
}

/** DynamoDB item (low-level JSON) for a tenant profile, keyed by contracts `keys.tenant`. */
export function tenantItem(t: TenantProfile, clientIds: string[]) {
  const k = keys.tenant(t.tenant_id);
  return {
    pk: { S: k.pk },
    sk: { S: k.sk },
    tenant_id: { S: t.tenant_id },
    display_name: { S: t.display_name },
    client_ids: { L: clientIds.map((c) => ({ S: c })) },
    channel: { S: t.channel },
    notify_threshold: { S: t.notify_threshold },
    merchant_watchlist: { L: t.merchant_watchlist.map((m) => ({ S: m })) },
    allow_channel_override: { BOOL: t.allow_channel_override },
  };
}
