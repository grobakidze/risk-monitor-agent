import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AppConfigSchema, type AgentInvocation, type AppConfig, type TenantContext, type Transaction } from "@risk-monitor/contracts";
import { stubModelFactory, type ModelFactory } from "../src/llm/models.js";
import type { EventPublisher, PublishResult } from "../src/notify/publisher.js";
import type { PipelineDeps } from "../src/pipeline.js";
import { setLogSink } from "../src/telemetry.js";
import { NullHistoryClient, type HistoryClient } from "../src/tools/history.js";
import { loadPrompt } from "../src/config.js";

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const baseConfig = (): AppConfig =>
  AppConfigSchema.parse(JSON.parse(readFileSync(`${ROOT}config/defaults.json`, "utf8")));

export const logs: Record<string, unknown>[] = [];
setLogSink((l) => logs.push(JSON.parse(l)));
export const logsWith = (msg: string) => logs.filter((l) => l.msg === msg);

export const acme: TenantContext = { tenant_id: "acme-bank", channel: "stable", notify_threshold: "high", merchant_watchlist: ["crypto", "gift card"] };
export const globex: TenantContext = { tenant_id: "globex-pay", channel: "canary", notify_threshold: "review", merchant_watchlist: [] };

let n = 0;
export const txn = (p: Partial<Transaction> = {}): Transaction => ({
  transaction_id: `t${++n}`,
  customer_id: "cust-001",
  amount: 25,
  currency: "GBP",
  merchant: "Tesco",
  timestamp: "2026-12-21T12:00:00Z",
  ...p,
});

export const invocation = (transactions: Transaction[], tenant = acme, p: Partial<AgentInvocation> = {}): AgentInvocation => ({
  run_id: "run_test_00000001",
  tenant,
  transactions,
  deadline_epoch_ms: Date.now() + 20_000,
  ...p,
});

export class RecordingPublisher implements EventPublisher {
  readonly mode = "local" as const;
  events: import("@risk-monitor/contracts").RiskDetectedEvent[] = [];
  fail = new Set<string>();
  async publish(evts: typeof this.events): Promise<PublishResult[]> {
    this.events.push(...evts);
    return evts.map((e) => ({ event_id: e.event_id, ok: !this.fail.has(e.transaction.transaction_id) }));
  }
}

export const deps = (p: Partial<PipelineDeps> = {}, modelFactory: ModelFactory = stubModelFactory()): PipelineDeps => ({
  config: baseConfig(),
  prompts: {
    screen: loadPrompt(`${ROOT}prompts`, "screen", "1.0.0"),
    review: loadPrompt(`${ROOT}prompts`, "review", "1.0.0"),
  },
  modelFactory,
  modelIds: { screen: "stub", review: "stub" },
  guardrailEnabled: false,
  historyClient: new NullHistoryClient() as HistoryClient,
  publisher: new RecordingPublisher(),
  ...p,
});
