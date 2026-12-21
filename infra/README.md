# Risk Monitor: infrastructure (AWS CDK, TypeScript)

Two stacks, both environment-agnostic. They deploy to the account and region of your AWS CLI profile, and `cdk synth` needs no credentials.

| Stack | What it creates |
|---|---|
| `RiskMonitorCiStack` | GitHub OIDC provider + `risk-monitor-github-deploy` role, plus the three prompt/eval registry tables. It's trusted only for `grobakidze/risk-monitor-agent` on `main` and in the `production` environment, and can only assume the CDK bootstrap roles |
| `RiskMonitorStack` | AgentCore Runtime (IAM inbound auth) + endpoints `stable` / `canary`, execution role. With `fullStack=true` (default) it also creates DynamoDB, the Guardrail, Cognito, API Gateway + adapter, the EventBridge webhooks, the mock receiver, alarms, the AgentCore Gateway for customer history and the hosted console (S3 + CloudFront) |

## Context flags

| Flag | Default | Meaning |
|---|---|---|
| `-c agentImage=skeleton\|agent` | `skeleton` | `skeleton` = `infra/skeleton` (tiny Node server). `agent` = repo root with `-f packages/agent/Dockerfile`, linux/arm64 |
| `-c fullStack=true\|false` | `true` | `false` = walking skeleton only (runtime, endpoints, role) |
| `-c stubHandlers=true\|false` | `false` | `true` = inline Lambda stubs instead of bundling `packages/api` / `packages/mock-webhook` |
| `-c canaryVersion=latest\|N` | `config/release.json` | Override the canary pin. `latest` = the runtime version this deploy creates |
| `-c stableVersion=N` | `config/release.json` | Override the stable pin |
| `-c screenModelId=… -c reviewModelId=…` | from `config/defaults.json` (`amazon.nova-lite-v1:0`, `amazon.nova-pro-v1:0`) | Bedrock model or inference-profile ids; they also scope the runtime's IAM |
| `-c historyMode=gateway\|embedded` | `gateway` | Customer history through AgentCore Gateway, or in-process (fallback) |
| `-c functionUrl=true` | `false` | Deploy the Function URL fallback front door (120 s, outside API Gateway throttling) |
| `-c tracing=true` | `false` | AgentCore X-Ray traces; needs CloudWatch Transaction Search in the account |
| `-c apiTimeoutMs=29000` | `29000` | API Gateway integration timeout. Values above 29000 need the approved quota |
| `-c alarmEmail=you@example.com` | none | SNS email subscription for the alarms |
| `-c existingOidcProviderArn=…` | none | Reuse the account's GitHub OIDC provider (only one is allowed per account) |
| `-c cognitoDomainPrefix=…` | `risk-monitor-<account>` | Cognito hosted domain prefix (globally unique) |

## Prerequisites

- Node 22 and Docker (buildx). The image is **linux/arm64**: native on Apple Silicon and `ubuntu-24.04-arm`; on x86 you need QEMU/binfmt.
- AWS CLI v2, **recent enough to have `aws bedrock-agentcore`** (2.27.x doesn't). Check with `aws bedrock-agentcore help`. Upgrade with `brew upgrade awscli`.
- A region with AgentCore Runtime and the configured models. This deployment uses `eu-west-2` with Amazon Nova Lite and Nova Pro, called in-region.
- Bedrock model access for those models. Claude models additionally need the Anthropic use-case form, once per account. The walking skeleton doesn't call Bedrock, so it deploys without model access.

```bash
npm install                                  # repo root
export AWS_PROFILE=<profile> AWS_REGION=eu-west-2
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
cd infra
```

## 1. Walking skeleton (optional first deploy)

```bash
npx cdk bootstrap aws://$ACCOUNT/$AWS_REGION        # once per account/region
npx cdk deploy RiskMonitorStack -c fullStack=false   # skeleton image, runtime v1, stable=canary=1
```

Test invoke (IAM/SigV4 with your CLI credentials). The session id must be at least 33 characters:

```bash
ARN=$(aws cloudformation describe-stacks --stack-name RiskMonitorStack \
  --query "Stacks[0].Outputs[?OutputKey=='RuntimeArn'].OutputValue" --output text)

aws bedrock-agentcore invoke-agent-runtime \
  --agent-runtime-arn "$ARN" \
  --qualifier stable \
  --runtime-session-id "smoke-$(date +%s)-00000000000000000000" \
  --content-type application/json \
  --accept application/json \
  --cli-binary-format raw-in-base64-out \
  --payload '{"run_id":"run_smoke_0001","tenant":{"tenant_id":"acme-bank","channel":"stable","notify_threshold":"high","merchant_watchlist":[]},"transactions":[{"transaction_id":"t1","customer_id":"c1","amount":10,"currency":"GBP","merchant":"Shop","timestamp":"2026-12-21T10:00:00Z"}],"deadline_epoch_ms":9999999999999}' \
  /dev/stdout
```

`--payload` is a blob, which is why `--cli-binary-format raw-in-base64-out` is there, and the trailing positional argument is the output file. Repeat with `--qualifier canary`. Expect `"prompt_version":{"screen":"skeleton",...}`.

## 2. CI role (once)

```bash
npx cdk deploy RiskMonitorCiStack
# If the account already has token.actions.githubusercontent.com:
#   npx cdk deploy RiskMonitorCiStack -c existingOidcProviderArn=arn:aws:iam::$ACCOUNT:oidc-provider/token.actions.githubusercontent.com
```

Then, in GitHub (run these yourself):

```bash
gh variable set AWS_REGION --body "$AWS_REGION"
gh secret set AWS_DEPLOY_ROLE_ARN --body "$(aws cloudformation describe-stacks --stack-name RiskMonitorCiStack \
  --query "Stacks[0].Outputs[?OutputKey=='DeployRoleArn'].OutputValue" --output text)"
```

- Create the **`production` environment** (Settings → Environments) with required reviewers. That's the manual approval gate.
- `promote` and `rollback` push the `config/release.json` bump to `main` with `GITHUB_TOKEN`. If `main` is protected, allow `github-actions[bot]` to bypass, or the push fails.

## 3. Full stack

```bash
npm run build                                          # repo root: Lambda bundling and the console need dist/
npx cdk deploy RiskMonitorStack -c agentImage=agent -c canaryVersion=latest
```

This is what the pipeline runs on every push to `main`. `-c stubHandlers=true` replaces the Lambdas with 501 stubs, for synthesising infrastructure without building the packages.

Call the API as a tenant machine client:

```bash
out() { aws cloudformation describe-stacks --stack-name RiskMonitorStack \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
POOL=$(out UserPoolId); CID=$(out ClientIdAcmeBank); TOKEN_URL=$(out TokenEndpoint); API=$(out ApiUrl)
SECRET=$(aws cognito-idp describe-user-pool-client --user-pool-id "$POOL" --client-id "$CID" \
  --query UserPoolClient.ClientSecret --output text)        # secrets stay in Cognito
TOKEN=$(curl -s -u "$CID:$SECRET" -d grant_type=client_credentials -d scope=risk-monitor/analyze "$TOKEN_URL" | jq -r .access_token)
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' "$API" \
  -d '{"transactions":[{"transaction_id":"t1","customer_id":"c1","amount":4999,"currency":"GBP","merchant":"Crypto gift card","timestamp":"2026-12-21T03:12:00Z"}]}'
# Fallback front door, if deployed with -c functionUrl=true (same token, up to 120 s): curl ... "$(out FunctionUrl)"
# Webhooks received: curl "$(out MockReceiverUrl)?tenant_id=acme-bank"
```

## Release model (endpoints and versions)

Verified against the `aws-cdk-lib/aws-bedrockagentcore` README and sources (2.279):

- Creating the runtime makes **version 1**. **Every update of the runtime resource** (image, env vars, role, network…) creates a new immutable version, and the built-in `DEFAULT` endpoint follows it.
- Named endpoints pin an `AgentRuntimeVersion`. The newest version is `GetAtt Runtime.AgentRuntimeVersion`.
- Changing only an endpoint's version doesn't update the runtime, so **no new version is created**.

Scheme: **`stable` = pinned number in `config/release.json`**, and **`canary` = `latest`** (follows the version each deploy creates). The pipeline passes `-c canaryVersion=latest`; `config/release.json` should also say `"canary": "latest"`.

| Action | What changes |
|---|---|
| Merge to `main` (code or prompt change) | New image → runtime v(N+1) → canary = N+1, stable stays N |
| Promote (after eval gate + approval) | `release.json` stable = N+1, commit, deploy → only the stable endpoint changes |
| Rollback (`rollback.yml`, version = K) | stable = K, commit, deploy → about 4 minutes, nothing rebuilt |
| Single tenant | change its `channel` in `config/tenants.local.json` (re-seeded on deploy) |

`config/release.json`, `infra/**`, docs and the non-agent workspaces are excluded from the agent image build context. A promote or rollback commit therefore keeps the same image asset hash, and an infra-only change doesn't create a runtime version either. Prompt or config changes do. (This was checked by synthesising before and after each kind of edit.)

Confirmed in this deployment: an endpoint can be moved back to an older version (stable was rolled back to v5 while canary served v6), and `RuntimeLatestVersion` / `CanaryVersion` report the new number right after the update. Not established: how many old versions AgentCore keeps.

## Limits and notes

- **API Gateway timeout:** 29 s by default. Larger values need the *Maximum integration timeout* quota (Regional APIs). `-c apiTimeoutMs` drives the integration timeout and the adapter's `REQUEST_BUDGET_MS` (timeout − 4 s). The Function URL fallback has a 120 s timeout and a 110 s budget.
- **Payload:** API Gateway caps bodies at 10 MB with no per-route setting. The adapter enforces the 25-transaction cap and a byte limit (`payload_too_large`).
- **The mock receiver's Function URL is public** (`auth NONE`). The optional fallback front door (`-c functionUrl=true`, off by default) is too, and verifies Cognito JWTs and the analyze scope in code. The mock receiver is demo-only and receives the `x-api-key` header from the EventBridge connection.
- **Alarms** (SNS topic `AlarmTopic`): `EventPublishFailed`, `ScreenerMiss` and `Degraded` (EMF, namespace `RiskMonitor`, summed over all `TenantId`/`PromptVersion` via Metrics Insights), plus webhook DLQ depth.
- Tables, pool and logs use `RemovalPolicy.DESTROY` (demo). `cdk destroy RiskMonitorStack` cleans up.

## Develop

```bash
npm run typecheck -w @risk-monitor/infra
npm test -w @risk-monitor/infra
npm run synth -w @risk-monitor/infra -- -c stubHandlers=true
```
