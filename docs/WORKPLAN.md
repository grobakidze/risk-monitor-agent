# Work plan: parallel agents

## Principles
1. **Contracts first, then fan out.** The lead writes `packages/contracts` (Zod schemas, event schema, config types, env-var and port contract) before any agent starts. After that the contracts are **frozen**. Changes go through the lead.
2. **Each agent owns its directories.** An agent edits only the paths it owns. Root files (`package.json`, `tsconfig.base.json`, `docker-compose.yml`, workflows) belong to the lead.
3. **Each agent works on its own branch in its own git worktree.** The lead merges and resolves the lockfile.
4. **Every agent can test its work alone.** Unit tests with a stubbed LLM, `cdk synth`, and mocks of neighbouring packages.
5. **The user approves anything outward-facing:** `cdk deploy`, creating AWS resources, pushing to GitHub, Bedrock calls that cost money.

## Roles and ownership

| Agent | Owns | Delivers | Depends on |
|---|---|---|---|
| **Lead** (main session) | root files, `packages/contracts`, `prompts/`, `config/`, `docker-compose.yml`, `README.md`, `docs/` | Scaffold, contracts, integration, merges, reviews, Part 4 answers | none |
| **A. Infra** | `infra/`, `.github/workflows/` | (1) Walking skeleton CDK: ECR, hello-world AgentCore runtime + endpoints, execution role, OIDC deploy role. (2) Full stack: Cognito, API GW, adapter Lambda + Function URL fallback, DynamoDB tables, EventBridge bus/rules/connections/API destinations/DLQ, mock receiver Lambda, Guardrail, alarms. (3) `ci.yml`, `deploy.yml`, `rollback.yml`, `release.json` wiring | contracts (env vars, table keys, event schema) |
| **B. Agent backend** | `packages/agent`, `packages/mcp-history` | Signals, Strands agent loop, Sonnet screen, batched Opus review + audit, policy gate, guardrail handling, `notify_risk_team` (EventBridge + local mode), HTTP app (`/ping`, `/invocations`), Dockerfile (ARM64), MCP server + client wiring, unit tests | contracts, prompts |
| **C. Edge and quality** | `packages/api`, `packages/mock-webhook`, `packages/evals` | Lambda adapter + local gateway + Function URL handler (shared core), mock webhook (local + Lambda), labelled fixtures, eval runner (`npm run eval -- --target <url>`) with pass/fail thresholds, unit tests | contracts |
| **D. Frontend** (stretch, starts after phase 2) | `packages/console`, `packages/e2e` | React + Vite console against the contract (MSW mocks first), Playwright specs run against compose with the stub LLM | contracts, working compose |

## Phases and timeline

| Phase | When | Lead | Infra (A) | Backend (B) | Edge (C) | Frontend (D) |
|---|---|---|---|---|---|---|
| **0. Prep** | Tonight, ~1h | git init, scaffold workspaces, contracts, prompts v1.0.0, config. **User:** AWS checks + quota request | none | none | none | none |
| **1. Skeleton + core** | Tonight → tomorrow ~12:00 | Review, merge | Walking skeleton → **user approves first deploy** → full stack synth | Agent core + tests | Adapter, mock webhook, fixtures, eval runner | none |
| **2. Integrate** | ~12:00–15:00 | Compose end to end (stub, then real Bedrock), merge | Full deploy to canary, pipeline green | MCP server + client, fixes from integration | Eval against compose, then canary | Console (MSW) |
| **3. Prove** | ~15:00–17:00 | **Hard cut 15:00**: no endpoint → ship compose + pipeline and say what blocked it | Eval gate in pipeline, prompt-bump demo PR | Fixes | Eval thresholds tuned | Console wired to compose, Playwright |
| **4. Ship** | 17:00–20:00 | README, Part 4 answers, screenshots, final review | Freeze | Freeze | Freeze | Only if everything else is green |

## Merge order
contracts → B (agent) → C (api, mock, evals) → compose runs end to end → A (infra) → D (frontend).

## Risks of running in parallel
- **Contract drift.** Mitigated by freezing contracts and having packages import the Zod schemas, never copy them.
- **Lockfile conflicts.** The lead regenerates `package-lock.json` at each merge. Agents add dependencies only to their own `package.json`.
- **Serial AWS bottleneck.** Deploys need the user's credentials and approval. The infra agent batches its deploy requests.
- **Review load on the lead.** More than 3 agents at once costs more attention than it saves. D starts only after phase 2 begins.
