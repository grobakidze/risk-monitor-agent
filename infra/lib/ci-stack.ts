/**
 * RiskMonitorCiStack: GitHub Actions OIDC provider + a deploy role.
 *
 * The role can only be assumed by workflows in `githubRepo` running on `main` or in the
 * `production` environment. It can't change resources itself: it may only assume the CDK
 * bootstrap roles (deploy, file/image publishing, lookup), which do the real work through
 * CloudFormation. It also gets two read-only calls the eval gate needs (stack outputs and
 * the Cognito client secrets of the demo tenants).
 *
 * It also owns the prompt and eval registry (three DynamoDB tables). They are governance records,
 * so they live with the pipeline, not with the app stack, and are retained if a stack is deleted.
 */
import { Aws, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";

export interface CiStackProps extends StackProps {
  githubRepo: string; // "owner/repo"
  /**
   * OIDC `sub` prefix when the repo uses GitHub's immutable subject claims, e.g.
   * "repo:owner@<ownerId>/name@<repoId>" (see GET /repos/{repo}/actions/oidc/customization/sub).
   * Bound to numeric ids, so it survives renames and can't be claimed by a re-created repo of the same name.
   */
  githubSubPrefix?: string;
  cdkQualifier: string;
  /** Name of the application stack the pipeline deploys (for DescribeStacks). */
  appStackName: string;
  /** Reuse an existing GitHub OIDC provider (only one per account is allowed). */
  existingOidcProviderArn?: string;
}

export const GITHUB_OIDC_URL = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_HOST = "token.actions.githubusercontent.com";

/** Must match packages/evals/src/registry.ts REGISTRY_TABLES / EVAL_RUNS_BY_SET_INDEX. */
export const REGISTRY = {
  prompts: "risk-monitor-prompts",
  evalSets: "risk-monitor-eval-sets",
  evalRuns: "risk-monitor-eval-runs",
  bySetIndex: "by-eval-set",
} as const;

export class CiStack extends Stack {
  readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, props: CiStackProps) {
    super(scope, id, props);

    const providerArn =
      props.existingOidcProviderArn ??
      new iam.OidcProviderNative(this, "GitHubOidc", {
        url: GITHUB_OIDC_URL,
        clientIds: ["sts.amazonaws.com"],
      }).oidcProviderArn;

    const repo = props.githubRepo;
    this.deployRole = new iam.Role(this, "GitHubDeployRole", {
      roleName: "risk-monitor-github-deploy",
      description: `GitHub Actions deploy role for ${repo} (main branch + production environment only)`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: "sts.amazonaws.com",
          // Exact subjects only: pushes/dispatches on main, and jobs bound to the `production` environment.
          // Pull requests (repo:...:pull_request) and other branches are NOT trusted.
          [`${GITHUB_OIDC_HOST}:sub`]: (props.githubSubPrefix ? [props.githubSubPrefix] : [`repo:${repo}`]).flatMap(
            (prefix) => [`${prefix}:ref:refs/heads/main`, `${prefix}:environment:production`],
          ),
        },
      }),
    });

    // cdk deploy: assume the bootstrap roles only.
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "AssumeCdkBootstrapRoles",
        actions: ["sts:AssumeRole", "sts:TagSession"],
        resources: [
          `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-${props.cdkQualifier}-deploy-role-${Aws.ACCOUNT_ID}-${Aws.REGION}`,
          `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-${props.cdkQualifier}-file-publishing-role-${Aws.ACCOUNT_ID}-${Aws.REGION}`,
          `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-${props.cdkQualifier}-image-publishing-role-${Aws.ACCOUNT_ID}-${Aws.REGION}`,
          `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/cdk-${props.cdkQualifier}-lookup-role-${Aws.ACCOUNT_ID}-${Aws.REGION}`,
        ],
      }),
    );

    // Eval gate: read stack outputs + fetch the demo tenants' client secrets (read-only).
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadAppStackOutputs",
        actions: ["cloudformation:DescribeStacks"],
        resources: [
          `arn:${Aws.PARTITION}:cloudformation:${Aws.REGION}:${Aws.ACCOUNT_ID}:stack/${props.appStackName}/*`,
        ],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadDemoClientSecrets",
        actions: ["cognito-idp:DescribeUserPoolClient"],
        // Pool id is not known here without coupling the stacks; scoped to this account + region.
        resources: [`arn:${Aws.PARTITION}:cognito-idp:${Aws.REGION}:${Aws.ACCOUNT_ID}:userpool/*`],
      }),
    );
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadDemoWebhookKeys",
        actions: ["secretsmanager:GetSecretValue"],
        // The eval gate reads the mock receiver with each tenant's webhook key.
        resources: [
          `arn:${Aws.PARTITION}:secretsmanager:${Aws.REGION}:${Aws.ACCOUNT_ID}:secret:risk-monitor/webhook-key/*`,
        ],
      }),
    );

    /* Prompt and eval registry. Git is the source of truth; the pipeline publishes here. */
    const registryTable = (id: string, tableName: string, sortKey?: string) =>
      new dynamodb.Table(this, id, {
        tableName,
        partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
        ...(sortKey ? { sortKey: { name: sortKey, type: dynamodb.AttributeType.STRING } } : {}),
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        removalPolicy: RemovalPolicy.RETAIN, // audit trail outlives any stack
      });
    const prompts = registryTable("PromptsTable", REGISTRY.prompts);
    const evalSets = registryTable("EvalSetsTable", REGISTRY.evalSets);
    const evalRuns = registryTable("EvalRunsTable", REGISTRY.evalRuns, "sk");
    evalRuns.addGlobalSecondaryIndex({
      indexName: REGISTRY.bySetIndex,
      partitionKey: { name: "eval_set", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "finished_at", type: dynamodb.AttributeType.STRING },
    });
    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "PublishToRegistry",
        // Write-once is enforced by conditional puts in the publisher; no Update/Delete is granted.
        actions: ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:Query"],
        resources: [prompts.tableArn, evalSets.tableArn, evalRuns.tableArn, `${evalRuns.tableArn}/index/${REGISTRY.bySetIndex}`],
      }),
    );

    new CfnOutput(this, "DeployRoleArn", {
      value: this.deployRole.roleArn,
      description: "Set as GitHub repo secret AWS_DEPLOY_ROLE_ARN",
    });
  }
}
