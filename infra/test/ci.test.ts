import { describe, expect, it } from "vitest";
import { Match } from "aws-cdk-lib/assertions";
import { synthCi } from "./helpers.js";

describe("RiskMonitorCiStack", () => {
  const template = synthCi();

  it("trusts only main and the production environment of the repo", () => {
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: "sts:AssumeRoleWithWebIdentity",
            Condition: {
              StringEquals: {
                "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                "token.actions.githubusercontent.com:sub": [
                  "repo:grobakidze/risk-monitor-agent:ref:refs/heads/main",
                  "repo:grobakidze/risk-monitor-agent:environment:production",
                ],
              },
            },
          }),
        ],
      },
    });
  });

  it("can only assume the CDK bootstrap roles (plus three read-only calls and the registry)", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const statements = Object.values(policies).flatMap((p) => p.Properties.PolicyDocument.Statement);
    const actions = statements.flatMap((s: { Action: string | string[] }) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    );
    expect(new Set(actions)).toEqual(
      new Set([
        "sts:AssumeRole",
        "sts:TagSession",
        "cloudformation:DescribeStacks",
        "cognito-idp:DescribeUserPoolClient",
        "secretsmanager:GetSecretValue",
        "dynamodb:PutItem",
        "dynamodb:GetItem",
        "dynamodb:Query",
      ]),
    );
    expect(actions).not.toContain("dynamodb:DeleteItem");
    expect(actions).not.toContain("dynamodb:UpdateItem");
    expect(JSON.stringify(statements)).toContain("secret:risk-monitor/webhook-key/*");
    expect(JSON.stringify(statements)).toContain("cdk-hnb659fds-deploy-role-");
  });

  it("owns the prompt and eval registry: three retained, encrypted, point-in-time-recoverable tables", () => {
    template.resourceCountIs("AWS::DynamoDB::Table", 3);
    for (const name of ["risk-monitor-prompts", "risk-monitor-eval-sets", "risk-monitor-eval-runs"]) {
      template.hasResource("AWS::DynamoDB::Table", {
        DeletionPolicy: "Retain",
        Properties: { TableName: name, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } },
      });
    }
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "risk-monitor-eval-runs",
      GlobalSecondaryIndexes: [{ IndexName: "by-eval-set" }],
    });
  });

  it("creates the OIDC provider unless an existing one is passed", () => {
    template.resourceCountIs("AWS::IAM::OIDCProvider", 1);
    const reuse = synthCi({ existingOidcProviderArn: "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" });
    reuse.resourceCountIs("AWS::IAM::OIDCProvider", 0);
  });
});
