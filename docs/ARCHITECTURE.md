# Risk Monitor Agent: Architecture

This is the design record: the decisions made before building, after a critical review. The system was built to it, with the changes below. The [README](../README.md) describes the running system.

## As built: what changed from the design

| Area | Design | As built, and why |
|---|---|---|
| Models | Claude Sonnet 5.5 screens, Claude Opus 5.5 reviews | **Amazon Nova Lite screens, Nova Pro reviews**, in-region in eu-west-2. Claude was not available to the runtime in this account. Model ids live only in `config/defaults.json` |
| Identity | Machine clients only, no user groups | Machine clients for tenant systems, **plus console users** for the hosted console. Each user is in exactly one `tenant-<id>` Cognito group, and the adapter derives the tenant from it |
| Customer history (MCP) | MCP server in the runtime container; AgentCore Gateway as the production path | **AgentCore Gateway** (IAM inbound auth, SigV4) with a Lambda target that reuses the MCP history service. The in-process server remains as a fallback (`historyMode=embedded`) |
| Signals | Seven deterministic signals | **Ten**, plus **policy risk floors**: micro-charges, a new-payee burst and instruction text hold a transaction at `review` or above whatever the model says |
| Evaluation | Labelled fixtures on canary | **Versioned eval sets** (a tuning set and independently written held-out sets), a versioned gate config, a CI versioning guard, and a write-once DynamoDB registry of prompts, sets and runs |
| Frontend | Stretch goal | **Built**: a React console (local and hosted on S3 + CloudFront with Cognito login) and 23 Playwright tests |
| Image build | Separate ARM64 build job pushing to ECR | `cdk deploy` builds the ARM64 image as a CDK asset on an `ubuntu-24.04-arm` runner |
| API timeout | Raise the API Gateway timeout via quota | The 29 s default holds for batches up to 25. The Function URL fallback (120 s) is opt-in (`-c functionUrl=true`), because it bypasses API Gateway throttling |

## 0. Decision log

| # | Decision | Choice |
|---|---|---|
| 1 | Language | **TypeScript everywhere** (agent, API, infra, console) |
| 2 | Infrastructure as code | **AWS CDK (TypeScript)**, `aws-cdk-lib/aws-bedrockagentcore` |
| 3 | Front door | **API Gateway (REST) + Cognito authorizer + Lambda adapter**, which invokes AgentCore Runtime with IAM. **Fallback:** Lambda Function URL + `aws-jwt-verify` (15-min limit) if the timeout quota isn't approved in time |
| 3b | Identity | **Machine clients:** one Cognito app client per tenant (client credentials), mapped by `client_id`. (Console users with one tenant group were added later.) |
| 4 | Webhook delivery | The Strands tool `notify_risk_team` (code-level guard) publishes `RiskDetected` to **EventBridge**, and a per-tenant rule sends it through an **API Destination** (API-key header, retries, DLQ) |
| 5 | AgentCore and MCP | **Observability on.** A **lightweight MCP server** (`get_customer_history`) that the agent consumes as an MCP client. (Built further: AgentCore Gateway in front of it.) |
| 6a | Models | **Two-stage, behind the `review.enabled` flag.** A small model screens all transactions. **One batched call to a larger model** reviews every flag plus **one audited clear per run** (random, seeded from `run_id`). (Designed for Claude Sonnet/Opus; runs on Nova Lite/Pro.) |
| 6b | Testing | **Unit tests with a stubbed LLM**, plus a **real-LLM eval gate** on canary before promotion (labelled fixtures: obvious-fraud recall = 100%, FP rate ≤ threshold, 0 injections obeyed) |
| 6c | API style | **Synchronous.** Batch cap of 25, time budget with `review_status: incomplete`, quota request filed but not relied on |
| 7 | Frontend | **Stretch goal** after eval and MCP: React (Vite + TS) console, then Playwright e2e tests, then hosting on S3/CloudFront. (All three built.) |
| 8 | Release model | **Ring-based** (tenant `channel` = `canary` / `stable`). Endpoint versions are **pinned in `config/release.json`**, so rollback is a commit or a parameterised deploy and the next `cdk deploy` doesn't undo it |

## 1. Goals and constraints

| Requirement (from brief) | How the design meets it |
|---|---|
| Takes transactions (amount, merchant, timestamp, customer ID) | Zod schema, validated at the edge and in the agent |
| LLM reasons about suspicious transactions | **Strands agent loop with tools**: deterministic signals, MCP customer history, Nova Lite screening, Nova Pro review |
| Calls an external webhook when risk is detected | The agent calls the `notify_risk_team` **tool**. The guard inside it (threshold + evidence) runs in code. Delivery goes through EventBridge for retries and the DLQ |
| Returns a summary of findings | Synchronous JSON with verdicts, deciding stage, `prompt_version` and summary |
| Containerised, reachable via API | One ARM64 image (Docker Compose and AgentCore Runtime) behind `POST /v1/analyze` |
| CI/CD: test, build, deploy | GitHub Actions + OIDC: tests, build, CDK deploy to canary, real-LLM eval gate, approval, stable |
| Secure | Cognito, server-derived tenant identity, least-privilege IAM, Bedrock Guardrail, Secrets Manager-backed connections, audit trail, hashed customer IDs in telemetry |

Principles:
- **Governed and auditable.**
- **No unsupported accusations.** Each flag must cite evidence.
- **Human in the loop.** The agent only *notifies*; it never blocks a transaction.
- **Honest isolation claims.**
- **Immutable, versioned releases.**

## 2. High-level architecture (AWS)

```mermaid
flowchart LR
    M2M[Tenant system / demo console<br/>Cognito client credentials] -->|HTTPS + JWT| APIGW[API Gateway REST<br/>POST /v1/analyze<br/>stage throttling]
    APIGW -->|Cognito authorizer| COG[(Cognito User Pool<br/>app client per tenant)]
    APIGW --> ADP[Lambda api-adapter TS<br/>client_id → tenant, validate,<br/>pick channel]
    ADP --> TEN[(DynamoDB tenants)]
    ADP -->|InvokeAgentRuntime IAM<br/>qualifier = stable / canary| RT

    subgraph RT[AgentCore Runtime: risk-monitor TS container]
      direction TB
      V[Validate] --> SIG[Deterministic signals]
      SIG --> AG[Strands agent loop<br/>Nova Lite screen]
      AG -->|MCP client| MCP[MCP server<br/>get_customer_history]
      AG --> REV[Nova Pro batched review<br/>flags + 1 audited clear<br/>flag review.enabled]
      REV --> GATE[Policy gate + merge]
      GATE --> NT[notify_risk_team tool]
    end

    MCP --> HIST[(DynamoDB history<br/>PK TENANT#id#CUST#hash)]
    AG & REV -->|Converse + Guardrail| BR[Amazon Bedrock]
    GATE --> RES[(DynamoDB results<br/>PK TENANT#id)]
    NT -->|PutEvents RiskDetected<br/>event_id = hash run_id, txn_id| EB[EventBridge bus]
    EB -->|rule per tenant<br/>detail.tenant_id| AD[API Destination<br/>Connection → Secrets Manager]
    AD --> WH[Tenant webhook]
    EB -.->|after retries| DLQ[(SQS DLQ)]
    RT -.->|OTel| CW[CloudWatch / AgentCore Observability]
```

In AWS, the demo tenants' webhooks point to a **mock receiver Lambda (Function URL)** that logs to DynamoDB, so the eval/smoke step can check that delivery happened.

### Components (changes since v0.2 in bold)

| Component | Notes |
|---|---|
| Cognito | **App client per tenant only** (client credentials, resource server + scope) |
| API Gateway REST | Cognito authorizer, request validator, **body size limit**, stage throttling. The 29 s default timeout is enough for a 25-transaction batch |
| **Fallback front door** | Lambda Function URL + `aws-jwt-verify` with the same adapter code. Used if the quota isn't approved |
| Lambda adapter | `client_id` → `tenant_id`. Batch cap. Passes `deadline`. Session ID = `tenant_id` + `run_id`, **padded to at least 33 characters** (an AgentCore requirement) |
| AgentCore Runtime | HTTP server on 8080 (`/ping`, `/invocations`). A plain `node:http` server (the TS `BedrockAgentCoreApp` requires a session id on every request, including health checks). Endpoints `stable` and `canary` pinned by `config/release.json` |
| **Strands agent loop** | Tools: `get_customer_history` (MCP), `notify_risk_team`. Structured output via Zod |
| **Review stage** | **One batched call** to the larger model, behind `review.enabled` |
| **MCP server** | Streamable HTTP. A sidecar container locally. In AWS, the same service runs as the Lambda target of an AgentCore Gateway. Reads tenant-scoped history |
| Policy gate | Evidence required. `screener_miss` when the audit overturns a clear. **Guardrail intervention maps to a `blocked_input` verdict, not a 500** |
| `notify_risk_team` | `PutEvents` with **`event_id = hash(run_id, txn_id)`** in the payload. **Partial failure is recorded as `event_published=false`** |
| Guardrail | Prompt-attack filter. **Transaction fields are wrapped as guard content and delimited/escaped in prompts.** The LLM never chooses the tenant, URL or secret |
| Telemetry | **`customer_id` is hashed** in logs and traces. Metrics: flags per prompt version, `screener_miss`, `review_incomplete`, DLQ depth, tokens |

## 3. Request lifecycle

```mermaid
sequenceDiagram
    participant C as Client
    participant G as API Gateway / Function URL
    participant L as Adapter
    participant A as Agent (Strands)
    participant H as MCP history
    participant S as Screen model (Nova Lite)
    participant O as Review model (Nova Pro)
    participant E as EventBridge

    C->>G: POST /v1/analyze (JWT, ≤25 txns)
    G->>L: verified claims
    L->>A: InvokeAgentRuntime(qualifier=channel, {tenant_id, txns, deadline})
    A->>A: validate, signals
    A->>H: get_customer_history (tool call, tenant-scoped)
    A->>S: screen batch with signals + history
    S-->>A: verdicts[]
    alt review.enabled
        A->>O: ONE batched call: flags + 1 audited clear (seed = hash(run_id))
        O-->>A: verdicts (incomplete if past deadline)
    end
    A->>A: policy gate, merge
    A->>E: notify_risk_team → PutEvents (≥ threshold)
    A-->>L: findings + summary + prompt_version
    L-->>C: 200 JSON
```

## 4. API contract (draft)

Request: `POST /v1/analyze` with `{ "transactions": [{ transaction_id, customer_id, amount, currency, merchant, timestamp }] }`. Between 1 and 25 transactions.

Response fields:
- `run_id`, `prompt_version`, `models`
- `summary`: `{ total, flagged, audited, screener_misses, highest_risk, narrative }`
- `findings[]`: `{ transaction_id, risk_level: none|low|review|high, decided_by: screen|review|audit, review_status, reasons[], signals[] }`
- `notification`: `{ event_published, event_ids[] }`

Webhook payload: `{ event_id, tenant_id, run_id, prompt_version, findings[] }`. Delivery is at-least-once, so the receiver deduplicates on `event_id`.

## 5. Multi-tenancy and isolation

| Layer | Mechanism |
|---|---|
| Identity | One app client per tenant. `tenant_id` is derived on the server from verified claims and never read from the body |
| Routing | Tenant `channel` (ring) pins the tenant to the `canary` or `stable` endpoint |
| Compute | AgentCore microVM per session. This isolates compute, **not IAM** |
| Webhooks | A rule, connection (secret) and API Destination per tenant. The agent never sees the URL or secret |
| Data | Partition keys prefixed with `TENANT#<id>` |
| Observability | `tenant_id` dimension. Customer IDs hashed |
| **Honest tiering** | **Pooled = logical isolation.** One runtime role can technically reach every tenant's rows. The next step is per-tenant scoped credentials (tag-based session policies, `LeadingKeys`). **Regulated tenants get a silo**: a separate runtime or account from the same pipeline, which is how Agentic Bakery already deploys into customer accounts |

## 6. Versioning, release and rollback

- **One artifact = code + prompts + default config**, image tagged with the git SHA. `prompt_version` is returned with every response and stored with every result and webhook.
- **`config/release.json`** pins `{ "stable": <version>, "canary": <version> }`. CDK reads it, so the pinned versions are the source of truth.
- **Ring-based rollout:**
  1. Deploy creates a new immutable runtime version.
  2. `canary` moves to it.
  3. The eval gate runs against canary.
  4. After manual approval, CI commits the bump to `stable`.
- **Rollback:** a one-line revert of `release.json` (or `workflow_dispatch` with a version parameter), then deploy. Nothing is rebuilt. A single tenant can also be moved by changing its channel.
- **Detection:** alarms on the audit overturn rate (`ScreenerMiss`), degraded runs and failed webhook publishes; a flag-rate alarm per prompt version is the next to add. Webhooks carry `prompt_version`, so downstream teams can bulk-dismiss alerts from a bad version.

## 7. CI/CD (GitHub Actions + OIDC, native ARM runners)

```mermaid
flowchart LR
    PR[Pull request] --> T[typecheck, lint, unit tests stub LLM, cdk synth]
    M[Merge to main] --> D[cdk deploy on ubuntu-24.04-arm<br/>builds the ARM64 image asset → new version → canary]
    D --> E[Real-LLM eval gate vs canary<br/>recall, FP rate, injection, webhook delivered]
    E --> G{Manual approval}
    G --> P[Commit stable bump in release.json → deploy]
    R[workflow_dispatch rollback] --> RB[stable ← previous version]
```

The README's release history shows this happening for real, prompt by prompt.

## 8. Local deployment (Docker Compose)

Services:
- `gateway` (same adapter code, static token → tenant)
- `agent` (same image)
- `mcp-history`
- `mock-webhook`
- `dynamodb-local`

Set `LLM_PROVIDER=stub` for deterministic runs, and `EVENTS_MODE=local` for a direct POST to the mock webhook.

## 9. Repository layout (npm workspaces)

```
risk-monitor/
├── packages/
│   ├── contracts/     # Zod schemas, event schema, config types (owned by lead)
│   ├── agent/         # Strands agent, signals, review, tools, HTTP app, Dockerfile
│   ├── mcp-history/   # MCP server: get_customer_history
│   ├── api/           # Lambda adapter + local gateway + Function URL fallback
│   ├── mock-webhook/  # local receiver + Lambda receiver for AWS
│   ├── evals/         # labelled fixtures + real-LLM eval runner
│   └── console/       # React + Vite console, Playwright tests in console/e2e
├── prompts/           # screen/1.0.0.md, review/1.0.0.md
├── config/            # defaults.json, release.json
├── infra/             # CDK app
├── docker-compose.yml
├── .github/workflows/ # ci.yml, deploy.yml, rollback.yml
├── docs/ARCHITECTURE.md
└── README.md
```

## 10. Stretch goals (in order)
1. ~~React console, then Playwright e2e, then hosting on S3/CloudFront~~ (built)
2. ~~AgentCore Gateway in front of the MCP server~~ (built)
3. HMAC-signed webhooks through a Lambda target
4. Async API (`202` + `GET /v1/runs/{id}`)
5. Per-tenant scoped credentials (session tags)
