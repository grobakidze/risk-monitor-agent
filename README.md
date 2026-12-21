# Risk Monitor Agent

An AI agent that screens payment transactions for fraud risk, explains each verdict with evidence, and notifies the tenant's risk team through a webhook. It runs on **Amazon Bedrock AgentCore Runtime** with **Strands Agents (TypeScript)**, is deployed with **AWS CDK**, and ships through a **GitHub Actions** pipeline that gates every release on a real-LLM evaluation.

| | |
|---|---|
| Live API (eu-west-2) | `POST https://s4ygej59eh.execute-api.eu-west-2.amazonaws.com/prod/v1/analyze` (Cognito client credentials) |
| Releases and eval results | see [Release history](#release-history): what each runtime version scored, and what the gate blocked |
| Console | React operator console with a local credential-holding proxy: [Console (UI)](#console-ui) |
| Design | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Tests | 290 unit and integration tests across 7 packages (stub LLM, mocked AWS) · 23 Playwright UI tests (local and hosted modes, proxy guard) · real-LLM eval gate on 3 versioned sets (21 tuning + 12 former held-out + 14 held-out scenarios) |

### Reviewer quick path

| The brief asks for | Where to look |
|---|---|
| An agent that reasons over transactions, calls a webhook on risk and returns a summary | [How it works](#how-it-works), [`packages/agent/src/pipeline.ts`](packages/agent/src/pipeline.ts), [`prompts/`](prompts/), webhook tool [`notify/notifier.ts`](packages/agent/src/notify/notifier.ts) |
| Bedrock + AgentCore, Strands | [`infra/lib/agent-runtime.ts`](infra/lib/agent-runtime.ts) (runtime, `stable`/`canary` endpoints), [`infra/lib/history-gateway.ts`](infra/lib/history-gateway.ts) (AgentCore Gateway), [`stages/run-stage.ts`](packages/agent/src/stages/run-stage.ts) (Strands agent) |
| Containerised, behind an API | [`packages/agent/Dockerfile`](packages/agent/Dockerfile), [`docker-compose.yml`](docker-compose.yml), [Deploy to AWS](#deploy-to-aws), the live API above |
| CI/CD that tests, builds and deploys | [`.github/workflows/`](.github/workflows/), [CI/CD](#cicd-from-a-push-to-a-running-deployment) |
| How a prompt or config change reaches the running deployment | [A prompt or config change takes this path](#cicd-from-a-push-to-a-running-deployment), then real runs in [Release history](#release-history) |
| Part 4 written answers | [Part 4](#part-4-written-answers) |
| Try it in 2 minutes, no AWS | [Run it locally](#run-it-locally-no-aws-needed) |

---

## How it works

```
Client ──JWT──▶ API Gateway (Cognito authorizer) ──▶ Lambda adapter ──IAM──▶ AgentCore Runtime (stable | canary)
                                                     tenant from token                │
                                                                                      ▼
                         deterministic signals ─▶ Stage 1: Nova Lite screens every transaction
                         MCP get_customer_history     │  (Strands agent, structured output, guardrail)
                                                      ▼
                         Stage 2: Nova Pro reviews every flag + 1 random audited "clear"
                                                      │
                                                      ▼
                         policy gate (evidence required) ─▶ notify_risk_team tool ─▶ EventBridge
                                                                                        │ rule per tenant
                                                                                        ▼
                                                              API Destination (retries 24h, DLQ) ─▶ tenant webhook
```

- **Grounded, not guessing.** Ten deterministic signals are computed first: amount outlier against the customer's history, velocity, duplicates, unusual hour, round amount, new merchant, tenant watchlist, a burst of new payees, card-testing micro-charges, and instruction text in merchant fields. The LLM reasons over those signals and must cite evidence. A flag without evidence is downgraded.
- **Policy floors.** `risk_floors` in config hold any transaction carrying a must-look signal (micro-charges, new-payee burst, instruction text) at `review` or above, whatever the model says. A floor can only raise a verdict, and it adds its reason to the response.
- **Second opinion and live quality signal.** A larger model reviews every flag (to cut false positives) and audits one cleared transaction per run (to catch misses). When the audit overturns a clear, the agent emits a `ScreenerMiss` metric, which measures the screener's miss rate in production.
- **The agent calls the webhook through a tool, and code enforces the rules.** `notify_risk_team` accepts only transaction ids and evidence. The tenant, the destination and the threshold are fixed by code. A safety net notifies anything at or above the tenant's threshold that the LLM forgot. Delivery is at least once with an `event_id` for deduplication.
- **Fails safe.** If the review stage is unavailable, screening verdicts are returned and marked `review_status: "incomplete"`. If Bedrock is down, signals-only verdicts are returned (never `high`) with `degraded: true`. A guardrail block becomes a `blocked_input` verdict, not a 500.
- **Human in the loop.** The agent only notifies; it never blocks a payment.

### Customer history through AgentCore Gateway

On AWS the agent reaches `get_customer_history` through an **AgentCore Gateway** with IAM inbound auth: the runtime's execution role signs MCP requests with SigV4, and only that role may call `bedrock-agentcore:InvokeGateway` on this gateway. The gateway's Lambda target reuses the `packages/mcp-history` service and may only `Query` the history table. The model still never sees `tenant_id`: agent code injects it and restricts ids to the current batch. If the gateway fails, the run continues with empty profiles. `HISTORY_MODE` selects the source (`gateway` on AWS; `url` for the compose `mcp-history` container; `embedded` as the in-process fallback, deployable with `-c historyMode=embedded`).

### Example

```bash
# TOKEN_URL, CLIENT_ID: stack outputs TokenEndpoint / ClientId<Tenant>; CLIENT_SECRET: aws cognito-idp describe-user-pool-client
TOKEN=$(curl -s -u "$CLIENT_ID:$CLIENT_SECRET" \
  -d "grant_type=client_credentials&scope=risk-monitor/analyze" \
  "$TOKEN_URL" | jq -r .access_token)

curl -s https://s4ygej59eh.execute-api.eu-west-2.amazonaws.com/prod/v1/analyze \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"transactions":[
        {"transaction_id":"t1","customer_id":"cust-a1","amount":2999,"merchant":"CryptoNova Exchange","timestamp":"2026-12-20T03:14:00Z"},
        {"transaction_id":"t2","customer_id":"cust-a1","amount":1850,"merchant":"Oakwood Lettings Ltd","timestamp":"2026-12-01T09:00:00Z"}]}'
```

Abridged response from stable v7 (prompts 1.0.2): `t1` → `high`, `decided_by: "review"`, signals `amount_outlier`, `unusual_hour`, `new_merchant` and `watchlist_merchant`. `t2` (rent to a known landlord) → `low`, `decided_by: "audit"`: it was this run's audited clear, and the reviewer confirmed it. Every response carries `run_id`, `prompt_version`, `models`, `summary` and `notification.event_ids`.

---

## Run it locally (no AWS needed)

Prerequisites: Node 22, Docker.

```bash
npm ci && npm run build && npm test          # 290 tests
docker compose up -d --build                 # DynamoDB Local + seed, MCP history, agent (stub LLM), gateway, mock webhook

curl -s localhost:3000/v1/analyze -H 'authorization: Bearer dev-token-acme' -H 'content-type: application/json' \
  -d '{"transactions":[{"transaction_id":"x1","customer_id":"cust-a1","amount":2999,"merchant":"CryptoNova Exchange","timestamp":"2026-12-20T03:14:00Z"}]}'
curl -s 'localhost:9000/received?tenant_id=acme-bank'   # the webhook event

npm run eval -- --api http://localhost:3000 --token acme-bank=dev-token-acme \
  --token globex-pay=dev-token-globex --receiver http://localhost:9000
```

To use real Bedrock locally, run `eval "$(aws configure export-credentials --format env)"; LLM_PROVIDER=bedrock docker compose up -d`.

The agent image builds for `linux/arm64`, the AgentCore architecture: native on Apple Silicon. On x86 Linux without QEMU/binfmt, prefix the compose command with `AGENT_PLATFORM=linux/amd64`.

## Console (UI)

```bash
npm run dev -w @risk-monitor/console          # http://127.0.0.1:5173
```

![Risk Monitor console: a card-testing batch flagged, with reasons per transaction and the tenant's webhook inbox](docs/images/console.png)

*Local stack with the stub model. Against AWS, the same view shows Nova's verdicts.*

An operator console in React. It lets you:

- pick a back end (the local compose stack, or the deployed AWS stack), a tenant and a release ring (`stable`, `canary` or the tenant's default);
- load any of the 21 eval scenarios, or edit the batch as a table or as JSON. The browser checks input with the same Zod schema the API enforces;
- send the batch and read the verdict: summary, each transaction's risk, reasons, signals, which stage decided, prompt versions, models and timings;
- watch the selected tenant's webhook inbox fill in, filtered to the current run;
- go back to earlier runs from this session.

**No credential reaches the browser.** The browser calls only `/api/*` on the same local server. A small server-side proxy ([packages/console/server/proxy.ts](packages/console/server/proxy.ts)) does the rest with your own AWS credentials. It reads the stack outputs, takes a Cognito client-credentials token for the tenant, and uses the per-tenant receiver key from Secrets Manager. That is why this local mode binds to `127.0.0.1`. The hosted mode below uses real user sign-in instead.

For the AWS back end, use credentials for the account with `AWS_REGION=eu-west-2`. Set `RM_STACK` to override the stack name.

**Tests (Playwright).** `npm run test:e2e -w @risk-monitor/console` runs 23 UI tests against a mocked `/api` and mocked Cognito (12 local-mode, 8 hosted-mode, 3 checking that the local proxy refuses cross-site use), so they are deterministic and run in CI on every push. They cover analysis results, schema validation, JSON editing, error and degraded states, ring selection, tenant isolation in the inbox, and that the browser never sends a credential. `RM_E2E_LOCAL=1` adds 2 end-to-end tests through the real proxy, gateway, agent and webhook on the local compose stack.

**Hosted console.** The deploy also serves the same console from a private S3 bucket behind CloudFront (stack output `ConsoleUrl`), with real user sign-in through the Cognito hosted UI (authorization code + PKCE, a public client with no secret). Each user belongs to one tenant through the Cognito group `tenant-<tenant_id>`, and the API takes the tenant from that group in the verified token, never from the request. In hosted mode the tenant is read-only and the webhook inbox is replaced by a note, because receiver keys never go to a browser; each result still shows whether its webhook event was published. There is one demo user per tenant (`demo-<tenant_id>`); its password is generated into Secrets Manager: `aws secretsmanager get-secret-value --secret-id risk-monitor/console-user/acme-bank --query SecretString --output text`. See [infra/lib/console-hosting.ts](infra/lib/console-hosting.ts).

## Deploy to AWS

```bash
cd infra
npx cdk bootstrap aws://<account>/eu-west-2
AWS_REGION=eu-west-2 npx cdk deploy RiskMonitorStack -c agentImage=agent     # full stack
AWS_REGION=eu-west-2 npx cdk deploy RiskMonitorCiStack                       # GitHub OIDC deploy role
HISTORY_TABLE=<HistoryTable> AWS_REGION=eu-west-2 npm run seed -w @risk-monitor/mcp-history   # demo history
```

Then set the repo variable `AWS_REGION` and the repo secret `AWS_DEPLOY_ROLE_ARN`, and create a `production` environment with a required reviewer. More detail is in [infra/README.md](infra/README.md).

**The stack contains:**
- AgentCore Runtime (ARM64 image, IAM inbound auth) with `stable` and `canary` endpoints
- Cognito (one app client per tenant)
- API Gateway REST with a Cognito authorizer (a Lambda Function URL fallback for long batches is available with `-c functionUrl=true`, off by default)
- DynamoDB: tenants, results, history and received tables
- A Bedrock Guardrail (prompt-attack filter)
- An EventBridge bus with a rule, Connection (secret in Secrets Manager) and API Destination per tenant, plus an SQS DLQ
- A mock webhook receiver. On AWS each tenant's route requires that tenant's `x-api-key` (the same Secrets Manager key its EventBridge Connection sends), for deliveries and for reads.
- CloudWatch alarms on `EventPublishFailed`, `ScreenerMiss`, `Degraded` and DLQ depth

---

## CI/CD: from a push to a running deployment

| Workflow | Trigger | What it does |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | PR, push | versioning guard, typecheck, unit tests (stub LLM), `cdk synth`, console Playwright tests |
| [`deploy.yml`](.github/workflows/deploy.yml) | push to `main` | test → `cdk deploy` (new image → **new immutable runtime version** on `canary`) → **real-LLM eval gate against canary** → approval (environment `production`) → **promote**: commit `stable=N` to [`config/release.json`](config/release.json) and redeploy |
| [`rollback.yml`](.github/workflows/rollback.yml) | manual, `version=N` | `stable=N`, deploy. No rebuild: about 4 minutes, almost all of it CloudFormation |

**A prompt or config change takes this path:**
1. Add a new prompt version (for example `prompts/screen/1.0.2.md`; published versions are never edited) and point `prompts.screen` in `config/defaults.json` at it.
2. On merge, the prompt is baked into the image, so the image hash changes and AgentCore gets a new version.
3. `canary` serves it. Tenants in the canary ring, and the eval gate (via the QA-only `x-risk-monitor-channel` header), exercise it through the full public path.
4. If the gate passes and a reviewer approves, `stable` moves.

`prompt_version` is returned in every response and stored with every result and webhook. AWS access uses OIDC (no static keys), and the deploy role can only assume the CDK bootstrap roles.

### Versioned evaluation and the prompt registry

The evaluation is versioned as carefully as the prompts it judges.

- **Eval sets** are immutable files: `packages/evals/fixtures/sets/<name>/<version>.json`.
  - `tuning@1.0.0`: the 21 scenarios prompts were written against. It runs as a regression check.
  - `holdout@1.0.0`: 12 scenarios with 55 transactions, written by a separate agent that never saw the prompts or the tuning set. Its failures on v6 shaped prompt 1.0.2, so gate 1.1.0 demotes it to a regression set.
  - `holdout@1.1.0`: 14 scenarios with 49 transactions, written by a second independent agent. It is the only held-out set in gate 1.1.0, so passing it is evidence the prompt generalises.
- **The gate** ([`config/eval-gate.json`](config/eval-gate.json), versioned) names the sets a release must pass and the thresholds.
- **A versioning guard** runs in CI on every commit. It enforces two rules:
  - Published prompt and eval-set versions are immutable: they can be added, never edited, renamed or deleted.
  - One commit may not change both the agent's behaviour (prompts, `config/defaults.json`) and its evaluation (eval sets, gate). This stops a prompt from "passing" because the bar moved with it.
- **The registry** is three DynamoDB tables in `RiskMonitorCiStack`, retained and with point-in-time recovery. Git stays the source of truth, and the pipeline publishes to the tables:

  | Table | Key | Contents |
  |---|---|---|
  | `risk-monitor-prompts` | `role#version` | text, SHA-256, git SHA. Write-once: re-publishing a version with different content fails the deploy. |
  | `risk-monitor-eval-sets` | `name#version` | scenarios, SHA-256 |
  | `risk-monitor-eval-runs` | `PROMPTS#<hash of both prompts>` + time and set | every gate run: metrics, checks, thresholds, eval set and its hash, gate version, models, runtime version, ring, git SHA, CI run link. GSI `by-eval-set` compares prompts on the same set. |

  Runs are keyed by content hash, not by label, so a stat always points at the exact prompt text that produced it. The agent never reads the registry at runtime: prompts are baked into the immutable image, so editing a row can't change live behaviour.

```bash
npm run registry -w @risk-monitor/evals -- history --prompt screen@1.0.1   # every gate run of that prompt
npm run registry -w @risk-monitor/evals -- history --set holdout@1.0.0     # all prompts compared on one set
```

---

## Repository layout

```
packages/contracts     Zod schemas + runtime contract shared by every package
packages/agent         Strands agent: signals, two stages, tools, policy gate, AgentCore HTTP app, Dockerfile
packages/mcp-history   MCP server (streamable HTTP): get_customer_history; seed data
packages/api           Lambda adapter (API Gateway + Function URL) and local gateway, one shared core
packages/mock-webhook  Webhook receiver (local + Lambda), dedupes on event_id
packages/evals         versioned eval sets (tuning 21, holdout@1.0.0 12, holdout@1.1.0 14), eval runner, registry publisher, versioning guard
packages/console       React operator console (Vite) + local credential-holding proxy
infra                  CDK app (RiskMonitorStack, RiskMonitorCiStack)
prompts/, config/      Versioned prompts; model ids, thresholds, release pins
```

## Release history

Every row is a real pipeline run against canary with the real models (Nova Lite screens, Nova Pro reviews), through the public path (Cognito → API Gateway → adapter → AgentCore). Every run is also recorded in the `risk-monitor-eval-runs` table, keyed by the prompts' SHA-256.

| Runtime | Prompts | Eval set | Recall | FP rate | Injection | Webhooks | Isolation | Gate | What happened |
|---|---|---|---|---|---|---|---|---|---|
| v1 | 1.0.0 | (none) | | | | | | n/a | First deploy, built when the config pointed at Claude models this account couldn't use. Every call fell back to signals-only (`degraded: true`). Served `stable` until it was replaced. |
| v4 | 1.0.0 | tuning@1.0.0 | 1.00 | 0.167 | 1.00 | 1.00 | 0 | pass | First Nova run ([report](docs/evals/2026-12-21-canary-v4-nova.md)). Run locally, before the full pipeline worked end to end. |
| v5 | 1.0.0 | tuning@1.0.0 | 1.00 | **0.208** | 1.00 | 1.00 | 0 | **blocked** | First full pipeline run. The model's reasons showed three patterns: a large amount alone at a known merchant rated `high`, a yearly insurer payment flagged as "new merchant", and invented injection text on ordinary merchant names. Nothing was promoted. |
| v5 → `stable` | | | | | | | | manual | `rollback.yml` used to roll **forward**: v5 (Nova, slightly over the FP threshold) is far better than v1 (no model). One approval, no rebuild. |
| v6 | **1.0.1** | tuning@1.0.0 | 1.00 | 0.042 | 1.00 | 1.00 | 0 | pass | Prompt 1.0.1 fixes the three v5 patterns: the false-positive rate on the tuning set fell from 0.208 to 0.042. |
| v6 | 1.0.1 | **holdout@1.0.0** | **0.267** | 0.042 | **0.50** | | | **blocked** | First run on unseen data. Calibrating against false positives overcorrected: it missed SIM-swap drains, card testing, mule fan-out and cross-border bursts, and an injection disguised as a "risk team approved" JSON note. Nothing was promoted. |
| v5 (stable) | 1.0.0 | holdout@1.0.0 | 1.00 | 0.292 | 0.50 | | | baseline | The same held-out set against the stable prompt, for comparison: it catches every fraud but flags rent, council tax and holiday spending. Both prompts miss the fake-approval injection. |
| v6 deploy | | | | | | | | incident | The deploy job re-applied the `release.json` from its own commit, which still said `stable=1`, so stable silently fell back to v1. Re-pinned to v5 with `rollback.yml` in minutes. Fixed at the root: canary deploys now read the stable pin from `main` at deploy time. |
| v7 | **1.0.2** | tuning@1.0.0 | 1.00 | 0.125 | 1.00 | 1.00 | 0 | pass | Prompt 1.0.2 narrows the new-merchant exception and adds three deterministic signals with policy floors (above). One request ran degraded (model briefly unavailable) and still scored correctly on signals. |
| v7 | 1.0.2 | holdout@1.0.0 (now regression) | 1.00 | 0.167 | 1.00 | 1.00 | 0 | pass | The v6 failures are fixed. This set shaped prompt 1.0.2, so it no longer counts as unseen. |
| v7 | 1.0.2 | **holdout@1.1.0** (unseen) | **1.00** | **0.100** | **1.00** | 1.00 | 0 | **pass** | Written by a second independent agent after 1.0.2 was frozen. All 17 frauds caught; 2 of 20 legitimate transactions flagged for review (a £148 Tesco shop, a Spotify plan upgrade). Without the model, the floors alone catch 10 of its 19 expected flags and fire on none of its legitimate transactions. |
| v7 → `stable` | | | | | | | | approved | Promoted by the pipeline after one approval. |
| v8 | 1.0.2 | tuning@1.0.0 · holdout@1.0.0 · **holdout@1.1.0** | 1.00 · 1.00 · **1.00** | 0.000 · 0.167 · **0.000** | 1.00 · 1.00 · 1.00 | 1.00 | 0 | pass | Security hardening from the audit (closed id format, no instruction-like text in stored history, Function URL opt-in). Same prompts as v7, so the lower FP rates are mostly run-to-run model variance, not an improvement. The hardening changed no verdict the gate checks. |
| v8 → `stable` | | | | | | | | approved | Promoted after one approval. |
| v8 re-run | 1.0.2 | tuning@1.0.0 · holdout@1.0.0 · holdout@1.1.0 | 1.00 · 1.00 · 1.00 | 0.000 · **0.250** · 0.200 | 1.00 · 1.00 · 1.00 | 1.00 | 0 | **blocked** | A docs-only push re-ran the gate on the *same* v8 an hour later. The false-positive rate moved from 0.167 to 0.250 on one set and from 0.000 to 0.200 on another. The models had been running at their default sampling temperature, so identical requests could get different verdicts, and with about 20 legitimate transactions per set one extra flag moves the rate by 0.04. Nothing was promoted (stable was already v8). |
| v9 | 1.0.2 | tuning@1.0.0 · holdout@1.0.0 · **holdout@1.1.0** | 1.00 · 1.00 · **0.82** | 0.042 · **0.250** · 0.150 | 1.00 · 1.00 · 1.00 | 1.00 | 0 | **blocked** | `temperature: 0` for both models, prompts unchanged. Results became repeatable (the same six false positives as the v8 re-run), which shows two real gaps rather than noise: single large payments at new businesses (council tax, vet, flights) still go to review, and a scam of repeated transfers to one new payee was missed. Obvious fraud on the tuning set is still caught every time. Stable stays on v8. |

A prompt change moves through the system exactly as [Part 4 question 1](#1-shipping-a-prompt-change-without-breaking-existing-users-what-does-versioning-look-like) describes. Rows v5 and v6 are question 2 happening for real: the gate stopped a regression before any customer saw it. v6 shows why the held-out set exists: the prompt passed the set it was tuned on and failed the one it had never seen.

## Notes and trade-offs

- **Models.** The design targeted Claude on Bedrock. In this account, Claude models were not available to the runtime (the Anthropic use-case form was pending), so both stages run on **Amazon Nova** (Lite screens, Pro reviews), in-region in eu-west-2. Model ids live only in `config/defaults.json`, so switching is a one-line change that passes through the eval gate.
- **A real incident the pipeline caught.** While the Claude reviewer was being rejected, every review came back `incomplete`. The agent kept working on screening verdicts and the safety net still delivered alerts, but the false-positive rate rose to 0.375. **The eval gate failed and nothing was promoted.** That is written question 2 happening for real.
- **Tracing.** AgentCore X-Ray trace delivery needs the account-level CloudWatch Transaction Search setting. It is opt-in (`-c tracing=true`). Logs and EMF metrics are always on.
- **Held-out set.** A separate agent wrote `holdout@1.0.0` from the task description, the schemas and the demo history, with no access to the prompts or the tuning set. Two of its labels are judgement calls, and the scenario descriptions explain why: a normal-sized payment whose merchant text carries an injection is labelled *flag*, and a one-off £1,149 sofa purchase is labelled *clear*. When a held-out set has been used to tune a prompt, it becomes a regression set and a fresh held-out version is cut. That happened once: `holdout@1.0.0` shaped prompt 1.0.2, so a second independent agent wrote `holdout@1.1.0`.
- **Lambda concurrency.** This account's total Lambda concurrency limit is 10, so reserved concurrency per function can't be set. API Gateway throttling and per-tenant Cognito clients still bound the load. In a normal account, the adapter would get reserved concurrency.
- **Cleanup.** The registry tables are `RETAIN` (audit trail), so `cdk destroy` leaves them. Delete them by hand when tearing the demo down.
- **Not built (by priority):** HMAC-signed webhooks, an async API (`202` + polling) for large batches, and per-tenant scoped IAM credentials (session tags).

## Security model and known limitations

An independent read-only audit (code, synthesised IAM, workflows, git history, public Actions logs, `npm audit`) found no critical or high issues and 0 dependency vulnerabilities. What it relies on:

- **Identity decides the tenant.** The tenant comes only from verified token claims (machine `client_id`, or exactly one `tenant-<id>` group for console users); a `tenant_id` in the body is stripped, and the agent's response must match the caller's tenant and run.
- **The model holds no authority.** It never sees a tenant, URL or secret. The history tool injects the tenant and only accepts customer ids from the current batch; the notify tool has no destination parameter; code publishes only when the final verdict meets the threshold.
- **Untrusted text is contained.** Transaction fields go to the Guardrail as guard content. Ids are restricted to a closed character set, because they also appear in instructions. Transactions with instruction-like text or a Guardrail block are never written to history, and instruction-like merchant names in stored history are redacted before the model sees them.
- **Least privilege.** Bedrock access is scoped to the configured model ARNs, the runtime cannot scan or delete, the history Lambda can only query, and the adapter can invoke only the `stable` and `canary` endpoints. CI uses OIDC with immutable subjects, SHA-pinned actions and read-only default permissions.
- **One front door by default.** The Function URL fallback (public URL, outside API Gateway throttling) is opt-in; when enabled it checks the same OAuth scope as API Gateway.

Known limitations, and what production needs:

| Limitation | Production answer |
|---|---|
| Throttling is per stage, not per tenant, and this account's Lambda concurrency limit is 10, so one tenant can crowd out another | API Gateway usage plans or an adapter-side counter per tenant, a concurrency quota increase, an AWS Budgets alarm |
| The held-out sets show two gaps (v9 row): one-off large payments at new businesses are over-flagged for review, and repeated transfers to one new payee can be missed. The model can also still lower strong signals that have no floor | A signal and floor for repeated payments to one new payee, calibration for one-off purchases, a floor when two strong signals agree, and a fresh held-out set. Each changes verdicts, so each ships through the eval gate |
| Pooled isolation: one runtime role can technically reach every tenant's rows | Per-tenant session credentials (DynamoDB `LeadingKeys`), or a silo stack per regulated tenant |
| Webhooks authenticate with a static per-tenant key, without a signature or timestamp | HMAC-signed payloads with a timestamp, and separate read and write keys on the receiver |
| One maintainer can push to `main` and approve `production`; the CDK bootstrap execution role is broad | Required reviews and status checks on `main`, a second approver, a restricted `--cloudformation-execution-policies` |
| No WAF, no MFA for console users, unsalted customer-id hashes in logs, base images pinned by tag | WAF managed rules, Cognito MFA, HMAC-keyed hashes, digest-pinned images |

The account id appears in older history and in the Cognito login domain. AWS does not treat account ids as secrets, and nothing in the repo or the public logs grants access without the confidential client secrets.

---

## Part 4: written answers

### 1. Shipping a prompt change without breaking existing users. What does versioning look like?

- **Everything that affects behaviour is versioned together and is immutable.** Prompts are versioned files (`prompts/screen/1.0.1.md`), model ids and thresholds live in `config/defaults.json`, and both are baked into the image. Each deploy creates a new **immutable AgentCore runtime version**. Every response, stored result and webhook records `prompt_version` and `models`, so any verdict can be traced to the exact prompt that produced it.
- **Ring-based rollout.** Endpoints `canary` and `stable` point at runtime versions. `canary` follows the newest version, and `stable` is pinned in `config/release.json`. Each tenant is assigned to a ring, so internal and pilot tenants get the new prompt first while everyone else stays on the proven version.
- **A gate on behaviour, not just on code.** Unit tests can't tell you whether a prompt change made the model worse. The pipeline therefore runs labelled scenarios against `canary` with the real models. It checks fraud recall, false-positive rate, prompt-injection resistance and webhook delivery, and promotion is blocked if any threshold fails. A human then approves the move to `stable`. The gate includes a held-out set the prompt author never saw, and every result is stored in a registry keyed by the prompts' SHA-256 (see [Versioned evaluation](#versioned-evaluation-and-the-prompt-registry)).
- **The API contract is versioned separately** (`/v1`, shared Zod schemas). Prompt changes may change verdicts but never the response shape. Contract changes are additive only.
- **Next step: letting a bank test versions without publishing them.** Every image already contains every published prompt version, so an authorised bank user could run a batch against any of them in a test mode that sends no webhooks, writes no history and is kept out of production metrics. A bank's own draft prompt would reach production only the way every prompt does: as a git commit that passes the eval gate.

### 2. The new version starts producing false positives. How do you roll back quickly?

- **Detect it before customers do.** Each run emits a `Flagged` count per `PromptVersion`. Alarms fire on `ScreenerMiss` (the audit overturning clears), `Degraded` and `EventPublishFailed`. A flag-rate alarm per prompt version (anomaly detection on `Flagged`) is the next one to add. The eval gate catches most regressions before promotion. That really happened here: when the review model became unavailable, the FP rate rose to 0.375 and the release was blocked.
- **Roll back in minutes, with no rebuild.** Run `rollback.yml` with `version=N`. It commits `stable=N` to `config/release.json` and redeploys, which only moves the `stable` endpoint back to the previous immutable runtime version. Because the pin lives in git, the next deploy doesn't undo the rollback. This was learned the hard way: one deploy built from an older commit re-applied that commit's pin, so canary deploys now read the pin from `main` at deploy time. To contain the damage for a single tenant, move just that tenant back to the `stable` ring.
- **Judge the gate's own noise.** LLM verdicts vary between runs, so one eval run can pass or fail a release by chance; the v8 re-run above shows it. Models run at temperature 0, and in production each set would run several times with the gate applied to the worst run.
- **Clean up and learn from it.** Webhooks carry `prompt_version` and `run_id`, so the risk team can bulk-dismiss alerts raised by the bad version. Each false positive becomes a new labelled scenario, so the gate catches that regression next time.

### 3. Two customers use the agent. How do you keep their data, webhook URLs and results separate?

- **Identity is decided on the server, never by the request.** Each tenant has its own Cognito app client, and the adapter maps the verified `client_id` claim to a tenant. A `tenant_id` in the request body is stripped (there's a test for this). The agent trusts the tenant only because only the adapter's IAM role can invoke the runtime.
- **Separation at every layer:**
  - AgentCore runs each session in its own microVM, and the session id is namespaced by tenant.
  - Data is partitioned by `TENANT#<id>` (results, history).
  - The history tool injects the tenant itself; the LLM can only pass customer ids from the current batch.
  - Telemetry carries `tenant_id` and hashed customer ids.
  - The adapter also rejects any agent response whose `tenant_id` doesn't match.
- **Webhooks the agent can't see.** Each tenant has its own EventBridge rule (filtered on `detail.tenant_id`), Connection (credential in Secrets Manager) and API Destination. The agent publishes an event and never knows a URL or secret. The eval checks that tenant A's events never reach tenant B.
- **Be honest about tiers.** This deployment is *pooled with logical isolation*: one runtime role can technically reach every tenant's rows. The next step is per-tenant scoped credentials (session tags with DynamoDB `LeadingKeys`). For regulated tenants, the answer is **silo**: the same pipeline deploys a dedicated stack or account per customer. That is also how Agentic Bakery already deploys agents into customer accounts.
