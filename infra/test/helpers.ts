import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CiStack } from "../lib/ci-stack.js";
import { loadConfig, type InfraConfig } from "../lib/config.js";
import { RiskMonitorStack } from "../lib/risk-monitor-stack.js";

export function synthApp(
  context: Record<string, unknown> = {},
  override: Partial<InfraConfig> = {},
): { app: App; config: InfraConfig; template: Template } {
  const app = new App({ context: { stubHandlers: true, ...context } });
  const config = { ...loadConfig(app.node), ...override };
  const stack = new RiskMonitorStack(app, "RiskMonitorStack", { config });
  return { app, config, template: Template.fromStack(stack) };
}

export function synthCi(context: Record<string, unknown> = {}): Template {
  const app = new App({ context });
  const config = loadConfig(app.node);
  const stack = new CiStack(app, "RiskMonitorCiStack", {
    githubRepo: config.githubRepo,
    cdkQualifier: config.cdkQualifier,
    appStackName: "RiskMonitorStack",
    existingOidcProviderArn: config.existingOidcProviderArn,
  });
  return Template.fromStack(stack);
}

type Statement = { Action: string | string[]; Resource?: unknown; Effect: string; Sid?: string };

/** All Allow statements of the inline policies attached to roles whose logical id starts with `rolePrefix`. */
export function statementsForRole(template: Template, rolePrefix: string): Statement[] {
  const policies = template.findResources("AWS::IAM::Policy");
  const out: Statement[] = [];
  for (const p of Object.values(policies)) {
    const roles = (p.Properties.Roles ?? []) as Array<{ Ref?: string }>;
    if (!roles.some((r) => r.Ref?.startsWith(rolePrefix))) continue;
    out.push(...(p.Properties.PolicyDocument.Statement as Statement[]));
  }
  return out;
}

export const actionsOf = (s: Statement): string[] => (Array.isArray(s.Action) ? s.Action : [s.Action]);
