/**
 * AgentCore Runtime for the risk-monitor agent container, plus the `stable` and `canary` endpoints.
 *
 * Versioning (verified against aws-cdk-lib 2.279 `aws-bedrockagentcore` README + sources):
 * - Creating the runtime creates version 1. Each later change to the runtime's configuration
 *   (image URI, env vars, role, network, protocol...) creates a new immutable version, and the
 *   built-in DEFAULT endpoint moves to it.
 * - Named endpoints point at an explicit `agentRuntimeVersion`. The runtime exposes the newest one as
 *   `GetAtt AgentRuntimeVersion` (`runtime.agentRuntimeVersion`). `Runtime.addEndpoint()` without a version
 *   uses exactly that token.
 * - Changing only an endpoint's version doesn't touch the runtime, so it creates no new version. That's what
 *   makes promote and rollback a no-rebuild, seconds-long deploy.
 *
 * Scheme:
 *   stable = pinned number from config/release.json (never "latest")
 *   canary = "latest" -> runtime.agentRuntimeVersion (follows every deploy), or a pinned number
 */
import path from "node:path";
import { Aws } from "aws-cdk-lib";
import * as agentcore from "aws-cdk-lib/aws-bedrockagentcore";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import { ENDPOINTS, INFRA_ROOT, LATEST, REPO_ROOT, parseModelId, type ReleasePins } from "./config.js";

export interface AgentRuntimeProps {
  agentImage: "skeleton" | "agent";
  release: ReleasePins;
  modelIds: string[];
  environment: Record<string, string>;
  /** X-Ray trace delivery (needs CloudWatch Transaction Search enabled in the account). */
  tracing: boolean;
}

/**
 * Files excluded from the agent image build context (repo root).
 * IMPORTANT: config/release.json must stay out of the image. Otherwise a promote/rollback commit
 * would change the asset hash, rebuild the image and create a new runtime version.
 * [VERIFY] agree with Agent B's Dockerfile and a root .dockerignore (CDK also honours .dockerignore).
 */
export const AGENT_IMAGE_EXCLUDES = [
  ".git",
  ".github",
  "**/node_modules",
  "**/cdk.out",
  "infra/cdk.out",
  "docs",
  "README.md",
  "config/release.json",
  "config/tenants.local.json",
  "**/*.pdf",
  ".env",
  ".env.*",
  // Workspaces the agent doesn't run: keep only package.json (so `npm ci` with workspaces still works)
  // so that infra/console/e2e/evals edits don't create new runtime versions.
  "infra/**",
  "!infra/package.json",
  "packages/console/**",
  "!packages/console/package.json",
  "packages/e2e/**",
  "!packages/e2e/package.json",
  "packages/evals/**",
  "!packages/evals/package.json",
];

export class AgentRuntime extends Construct {
  readonly runtime: agentcore.Runtime;
  readonly stable: agentcore.RuntimeEndpoint;
  readonly canary: agentcore.RuntimeEndpoint;

  constructor(scope: Construct, id: string, props: AgentRuntimeProps) {
    super(scope, id);

    const artifact =
      props.agentImage === "agent"
        ? agentcore.AgentRuntimeArtifact.fromAsset(REPO_ROOT, {
            file: "packages/agent/Dockerfile",
            platform: Platform.LINUX_ARM64,
            exclude: AGENT_IMAGE_EXCLUDES,
          })
        : agentcore.AgentRuntimeArtifact.fromAsset(path.join(INFRA_ROOT, "skeleton"), {
            platform: Platform.LINUX_ARM64,
          });

    this.runtime = new agentcore.Runtime(this, "Runtime", {
      runtimeName: "risk_monitor",
      description: `Risk Monitor agent (${props.agentImage})`,
      agentRuntimeArtifact: artifact,
      // IAM (SigV4) inbound auth: only principals with bedrock-agentcore:InvokeAgentRuntime (the adapter) can call it.
      authorizerConfiguration: agentcore.RuntimeAuthorizerConfiguration.usingIAM(),
      protocolConfiguration: agentcore.ProtocolType.HTTP,
      environmentVariables: props.environment,
      // AgentCore Observability: X-Ray trace delivery. The construct grants X-Ray/logs and
      // cloudwatch:PutMetricData (namespace bedrock-agentcore) to the execution role.
      // Requires the account-level "Transaction Search" setting (CloudWatch -> Settings -> X-Ray traces),
      // so it is opt-in: `-c tracing=true`. Logs + EMF metrics flow either way.
      tracingEnabled: props.tracing,
    });

    this.addModelPermissions(props.modelIds);

    this.stable = this.runtime.addEndpoint(ENDPOINTS.stable, {
      version: props.release.stable,
      description: "Stable ring: pinned by config/release.json",
    });
    this.canary = this.runtime.addEndpoint(ENDPOINTS.canary, {
      // undefined -> addEndpoint() falls back to runtime.agentRuntimeVersion (newest version).
      version: props.release.canary === LATEST ? undefined : props.release.canary,
      description:
        props.release.canary === LATEST
          ? "Canary ring: follows the newest runtime version"
          : "Canary ring: pinned by config/release.json",
    });
  }

  /** Version the canary endpoint serves (a token when canary = latest). */
  get canaryVersion(): string {
    return this.canary.agentRuntimeVersion;
  }

  get role(): iam.IRole {
    return this.runtime.role;
  }

  /** bedrock:InvokeModel* on the configured inference profiles and their underlying foundation models only. */
  private addModelPermissions(modelIds: string[]): void {
    const p = Aws.PARTITION;
    const profileArns: string[] = [];
    const viaProfileFmArns: string[] = [];
    const directFmArns: string[] = [];

    for (const id of [...new Set(modelIds)]) {
      const m = parseModelId(id);
      if (m.profileId) {
        profileArns.push(`arn:${p}:bedrock:${Aws.REGION}:${Aws.ACCOUNT_ID}:inference-profile/${m.profileId}`);
        // A cross-region profile routes to the FM in any of its member regions; a global one to "any region".
        viaProfileFmArns.push(`arn:${p}:bedrock:*::foundation-model/${m.foundationModelId}`);
        if (m.isGlobal) {
          // [VERIFY] AWS docs show global profiles also needing the region-less FM ARN.
          viaProfileFmArns.push(`arn:${p}:bedrock:::foundation-model/${m.foundationModelId}`);
        }
      } else {
        directFmArns.push(`arn:${p}:bedrock:${Aws.REGION}::foundation-model/${m.foundationModelId}`);
      }
    }

    // Converse/ConverseStream are authorised by these two actions (there is no separate bedrock:Converse action).
    const invokeActions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"];

    if (profileArns.length > 0) {
      this.runtime.role.addToPrincipalPolicy(
        new iam.PolicyStatement({ sid: "InvokeInferenceProfiles", actions: invokeActions, resources: profileArns }),
      );
      this.runtime.role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          sid: "InvokeFoundationModelsViaProfile",
          actions: invokeActions,
          resources: viaProfileFmArns,
          // Only usable through one of our inference profiles, not directly.
          conditions: { StringLike: { "bedrock:InferenceProfileArn": profileArns } },
        }),
      );
    }
    if (directFmArns.length > 0) {
      this.runtime.role.addToPrincipalPolicy(
        new iam.PolicyStatement({ sid: "InvokeFoundationModels", actions: invokeActions, resources: directFmArns }),
      );
    }
  }
}
