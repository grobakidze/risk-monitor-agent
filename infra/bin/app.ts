#!/usr/bin/env node
/**
 * CDK app. Stacks are environment-agnostic (account/region come from the CLI profile at deploy time),
 * so `cdk synth` needs no AWS credentials.
 *
 * Context (see infra/README.md):
 *   -c agentImage=skeleton|agent   -c fullStack=true|false   -c stubHandlers=true|false
 *   -c screenModelId=...  -c reviewModelId=...  -c apiTimeoutMs=29000
 *   -c canaryVersion=latest|N  -c stableVersion=N   (override config/release.json)
 *   -c alarmEmail=...  -c cognitoDomainPrefix=...  -c existingOidcProviderArn=...
 */
import { App, Tags } from "aws-cdk-lib";
import { CiStack } from "../lib/ci-stack.js";
import { loadConfig } from "../lib/config.js";
import { RiskMonitorStack } from "../lib/risk-monitor-stack.js";

const app = new App();
const config = loadConfig(app.node);

const appStackName = "RiskMonitorStack";

new CiStack(app, "RiskMonitorCiStack", {
  description: "Risk Monitor: GitHub Actions OIDC deploy role",
  githubRepo: config.githubRepo,
  githubSubPrefix: config.githubSubPrefix,
  cdkQualifier: config.cdkQualifier,
  appStackName,
  existingOidcProviderArn: config.existingOidcProviderArn,
});

new RiskMonitorStack(app, appStackName, {
  description: "Risk Monitor: AgentCore runtime, API, webhooks, data",
  config,
});

Tags.of(app).add("project", "risk-monitor");
