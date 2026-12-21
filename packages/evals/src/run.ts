/**
 * Real-LLM eval runner.
 *   npm run eval -- --api http://localhost:3000 --token acme-bank=dev-token-acme --token globex-pay=dev-token-globex \
 *                   --receiver http://localhost:9000
 * Exit code 1 if any threshold fails.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  AnalyzeResponseSchema,
  CHANNEL_OVERRIDE_HEADER,
  ChannelSchema,
  TenantProfileSchema,
  type Channel,
  type RiskLevel,
} from "@risk-monitor/contracts";
import { ClientCredentialsTokens, StaticTokens, parseClient, splitPair, type TokenProvider } from "./auth.js";
import {
  DEFAULT_THRESHOLDS,
  isFlag,
  allPassed,
  checkWebhooks,
  computeMetrics,
  evaluate,
  type ReceivedEvent,
  type ScenarioRun,
  type Thresholds,
} from "./metrics.js";
import { renderMarkdown } from "./report.js";
import { DEFAULT_GATE_FILE, loadGate, loadPrompts, type GateConfig } from "./gate.js";
import { docClient, recordRun } from "./registry.js";
import { filterScenarios, loadSet, loadSetFile, type EvalSet, type Scenario } from "./scenarios.js";

export const DEFAULT_TENANTS_FILE = fileURLToPath(new URL("../../../config/tenants.local.json", import.meta.url));

export interface EvalOptions {
  api: string;
  tokens: TokenProvider;
  receiver?: string;
  /** Per-tenant x-api-key for reading the deployed receiver (it requires the tenant's webhook key). */
  receiverKeys?: Record<string, string>;
  thresholds: Thresholds;
  out: string;
  filter?: string;
  concurrency: number;
  /** Explicit scenario file (ad hoc runs). Without it, the sets named in the gate config are run. */
  scenariosFile?: string;
  gateFile: string;
  /** Write each set's result to the eval-runs registry table. */
  record: boolean;
  notifyThresholds: Record<string, RiskLevel>;
  webhookWaitMs: number;
  requestTimeoutMs: number;
  /** Release ring to test (sent as CHANNEL_OVERRIDE_HEADER; needs allow_channel_override tenants). */
  channel?: Channel;
}

const USAGE = `Usage: npm run eval -- --api <baseUrl> (--token <tenant>=<bearer> ... | --token-url <url> --client <tenant>=<id>:<secret> ...)
  [--receiver <mock receiver base url>] [--receiver-key <tenant>=<x-api-key> ...] [--thresholds <json|file>] [--out <dir>] [--filter <tag|scenario id>]
  [--concurrency <n>] [--scenarios <file> | --gate <eval-gate.json>] [--record] [--tenants <tenants.json>] [--webhook-wait <seconds>] [--scope <scope>]
  [--channel stable|canary]   test a specific release ring (eval gate uses canary)`;

export const parseCli = async (argv: string[]): Promise<EvalOptions> => {
  const { values } = parseArgs({
    args: argv,
    options: {
      api: { type: "string" },
      token: { type: "string", multiple: true },
      "token-url": { type: "string" },
      client: { type: "string", multiple: true },
      scope: { type: "string", default: "risk-monitor/analyze" },
      receiver: { type: "string" },
      "receiver-key": { type: "string", multiple: true },
      thresholds: { type: "string" },
      out: { type: "string", default: "reports" },
      filter: { type: "string" },
      concurrency: { type: "string", default: "2" },
      scenarios: { type: "string" },
      gate: { type: "string" },
      record: { type: "boolean", default: false },
      tenants: { type: "string" },
      "webhook-wait": { type: "string", default: "30" },
      "request-timeout": { type: "string", default: "90" },
      channel: { type: "string" },
      help: { type: "boolean" },
    },
    allowPositionals: false,
  });
  if (values.help || !values.api) throw new Error(USAGE);

  let tokens: TokenProvider;
  if (values["token-url"]) {
    const clients = Object.fromEntries((values.client ?? []).map((c) => parseClient(c)));
    if (Object.keys(clients).length === 0) throw new Error("--token-url needs at least one --client\n" + USAGE);
    tokens = new ClientCredentialsTokens(values["token-url"], clients, values.scope);
  } else {
    const map = Object.fromEntries((values.token ?? []).map(splitPair));
    if (Object.keys(map).length === 0) throw new Error("provide --token or --token-url/--client\n" + USAGE);
    tokens = new StaticTokens(map);
  }

  // Thresholds come from the versioned gate config; --thresholds overrides for ad hoc runs.
  const gateFile = values.gate ?? DEFAULT_GATE_FILE;
  let thresholds = values.scenarios ? DEFAULT_THRESHOLDS : (await loadGate(gateFile)).thresholds;
  if (values.thresholds) {
    const raw = values.thresholds.trim().startsWith("{") ? values.thresholds : await readFile(values.thresholds, "utf8");
    thresholds = { ...DEFAULT_THRESHOLDS, ...(JSON.parse(raw) as Partial<Thresholds>) };
  }

  const tenantProfiles = TenantProfileSchema.array().parse(
    JSON.parse(await readFile(values.tenants ?? DEFAULT_TENANTS_FILE, "utf8")),
  );
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");

  const channel = values.channel ? ChannelSchema.parse(values.channel) : undefined;

  return {
    ...(channel ? { channel } : {}),
    api: values.api.replace(/\/+$/, ""),
    tokens,
    ...(values.receiver ? { receiver: values.receiver.replace(/\/+$/, "") } : {}),
    ...(values["receiver-key"]?.length ? { receiverKeys: Object.fromEntries(values["receiver-key"].map(splitPair)) } : {}),
    thresholds,
    out: values.out!,
    ...(values.filter ? { filter: values.filter } : {}),
    concurrency,
    ...(values.scenarios ? { scenariosFile: values.scenarios } : {}),
    gateFile,
    record: values.record ?? false,
    notifyThresholds: Object.fromEntries(tenantProfiles.map((t) => [t.tenant_id, t.notify_threshold])),
    webhookWaitMs: Number(values["webhook-wait"]) * 1000,
    requestTimeoutMs: Number(values["request-timeout"]) * 1000,
  };
};

/** Simple bounded-concurrency map that preserves order. */
export const mapPool = async <T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
};

export const runScenario = async (
  s: Scenario,
  opts: Pick<EvalOptions, "api" | "tokens" | "requestTimeoutMs" | "channel">,
  fetchImpl: typeof fetch = fetch,
): Promise<ScenarioRun> => {
  const started = performance.now();
  try {
    const token = await opts.tokens.token(s.tenant);
    const res = await fetchImpl(`${opts.api}/v1/analyze`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-request-id": `eval-${s.id}-${Date.now()}`, ...(opts.channel ? { [CHANNEL_OVERRIDE_HEADER]: opts.channel } : {}) },
      body: JSON.stringify({ ...(s.extra_body ?? {}), transactions: s.transactions }),
      signal: AbortSignal.timeout(opts.requestTimeoutMs),
    });
    const text = await res.text();
    const latency_ms = performance.now() - started;
    if (!res.ok) return { scenario: s, status: res.status, latency_ms, error: text.slice(0, 300) };
    const parsed = AnalyzeResponseSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return { scenario: s, status: res.status, latency_ms, error: "response failed AnalyzeResponseSchema" };
    return { scenario: s, status: res.status, latency_ms, response: parsed.data };
  } catch (err) {
    return { scenario: s, status: 0, latency_ms: performance.now() - started, error: (err as Error).message };
  }
};

export const fetchReceived = async (
  receiver: string,
  tenants: string[],
  fetchImpl: typeof fetch = fetch,
  receiverKeys?: Record<string, string>,
): Promise<Record<string, ReceivedEvent[]>> => {
  const out: Record<string, ReceivedEvent[]> = {};
  for (const t of tenants) {
    const key = receiverKeys?.[t];
    const res = await fetchImpl(`${receiver}/received?tenant_id=${encodeURIComponent(t)}`, {
      ...(key ? { headers: { "x-api-key": key } } : {}),
    });
    if (!res.ok) throw new Error(`receiver returned ${res.status} for ${t}`);
    out[t] = ((await res.json()) as { events?: ReceivedEvent[] }).events ?? [];
  }
  return out;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SetContext {
  set: EvalSet;
  role: "regression" | "holdout" | "adhoc";
  gate?: { version: string; sha256: string };
}

export const runEval = async (opts: EvalOptions, ctx: SetContext, fetchImpl: typeof fetch = fetch) => {
  const started_at = new Date().toISOString();
  const scenarios = filterScenarios(ctx.set.scenarios, opts.filter);
  if (scenarios.length === 0) throw new Error(`no scenarios match --filter ${opts.filter}`);

  const runs = await mapPool(scenarios, opts.concurrency, async (s) => {
    const r = await runScenario(s, opts, fetchImpl);
    console.error(`  ${r.response ? "ok " : "ERR"} ${s.id} (${r.status || "network"}, ${Math.round(r.latency_ms)} ms)${r.error ? ` ${r.error.slice(0, 120)}` : ""}`);
    return r;
  });

  // Webhook delivery is asynchronous (EventBridge → API Destination): poll until all arrive or time out.
  let received: Record<string, ReceivedEvent[]> | undefined;
  if (opts.receiver) {
    const tenants = [...new Set([...Object.keys(opts.notifyThresholds), ...scenarios.map((s) => s.tenant)])];
    const deadline = Date.now() + opts.webhookWaitMs;
    for (;;) {
      received = await fetchReceived(opts.receiver, tenants, fetchImpl, opts.receiverKeys);
      const check = checkWebhooks(runs, opts.notifyThresholds, received);
      if (check.missing.length === 0 || Date.now() >= deadline) break;
      console.error(`  waiting for ${check.missing.length} webhook(s)...`);
      await sleep(2000);
    }
  }

  const metrics = computeMetrics(runs, { thresholds: opts.notifyThresholds, ...(received ? { received } : {}) });
  const checks = evaluate(metrics, opts.thresholds);
  const finished_at = new Date().toISOString();
  const meta = {
    api: opts.api,
    started_at,
    finished_at,
    ...(opts.filter ? { filter: opts.filter } : {}),
    // The receiver URL is deliberately not recorded: reports are CI artifacts on a public repo.
    webhooks_checked: Boolean(opts.receiver),
    ...(opts.channel ? { channel: opts.channel } : {}),
    eval_set: { name: ctx.set.name, version: ctx.set.version, sha256: ctx.set.sha256, role: ctx.role },
    ...(ctx.gate ? { gate: ctx.gate } : {}),
    git_sha: process.env.GITHUB_SHA ?? "local",
    models: [...new Set(runs.flatMap((r) => (r.response ? [`${r.response.models.screen} / ${r.response.models.review ?? "none"}`] : [])))],
    prompt_versions: [
      ...new Set(runs.flatMap((r) => (r.response ? [`screen ${r.response.prompt_version.screen} / review ${r.response.prompt_version.review}`] : []))),
    ],
  };
  const markdown = renderMarkdown(meta, metrics, checks, runs);
  const firstOk = runs.find((r) => r.response)?.response;
  const report = {
    meta,
    /** What was measured (all responses in a run share one runtime version). */
    measured: firstOk ? { prompt_version: firstOk.prompt_version, models: firstOk.models } : undefined,
    passed: allPassed(checks),
    thresholds: opts.thresholds,
    checks,
    metrics,
    runs: runs.map((r) => ({
      scenario_id: r.scenario.id,
      tenant: r.scenario.tenant,
      tags: r.scenario.tags,
      status: r.status,
      latency_ms: Math.round(r.latency_ms),
      error: r.error,
      run_id: r.response?.run_id,
      degraded: r.response?.degraded,
      summary: r.response?.summary,
      findings: r.response?.findings.map((f) => ({
        transaction_id: f.transaction_id,
        expected: r.scenario.expected[f.transaction_id],
        risk_level: f.risk_level,
        decided_by: f.decided_by,
        review_status: f.review_status,
        signals: f.signals,
        reasons: f.reasons,
        blocked_input: f.blocked_input,
      })),
      notification: r.response?.notification,
    })),
  };
  return { report, markdown, passed: report.passed };
};

const isCorrect = (expected: string | undefined, level: RiskLevel) =>
  expected === "either" || (expected === "flag" && isFlag(level)) || (expected === "clear" && !isFlag(level));

/** The sets to run: an explicit --scenarios file, or every set the gate config names. */
const resolveSets = async (opts: EvalOptions): Promise<{ contexts: SetContext[]; gate?: GateConfig }> => {
  if (opts.scenariosFile) return { contexts: [{ set: await loadSetFile(opts.scenariosFile), role: "adhoc" }] };
  const gate = await loadGate(opts.gateFile);
  const contexts: SetContext[] = [];
  for (const s of gate.sets) contexts.push({ set: await loadSet(s.name, s.version), role: s.role, gate: { version: gate.version, sha256: gate.sha256 } });
  return { contexts, gate };
};

const main = async () => {
  let opts: EvalOptions;
  try {
    opts = await parseCli(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
  const { contexts, gate } = await resolveSets(opts);
  const prompts = opts.record ? await loadPrompts() : [];
  const db = opts.record ? docClient() : undefined;
  console.error(`Running eval against ${opts.api}${gate ? ` (gate ${gate.version}: ${contexts.map((c) => `${c.set.name}@${c.set.version}`).join(", ")})` : ""}`);

  const outDir = resolve(opts.out);
  await mkdir(outDir, { recursive: true });
  let allOk = true;
  for (const ctx of contexts) {
    console.error(`\n== ${ctx.set.name}@${ctx.set.version} (${ctx.role}, sha256 ${ctx.set.sha256.slice(0, 12)}…)`);
    const { report, markdown, passed } = await runEval(opts, ctx);
    allOk &&= passed;
    const stamp = report.meta.finished_at.replace(/[:.]/g, "-");
    const base = join(outDir, `eval-${ctx.set.name}-${ctx.set.version}-${stamp}.local`);
    await writeFile(`${base}.json`, JSON.stringify(report, null, 2) + "\n");
    await writeFile(`${base}.md`, markdown);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + "\n");
    console.log(markdown);
    console.error(`Report: ${base}.json`);

    const first = report.measured;
    if (db && first) {
      const item = await recordRun(db, prompts, {
        set: { name: ctx.set.name, version: ctx.set.version, sha256: ctx.set.sha256, role: ctx.role },
        gate: ctx.gate ?? { version: "adhoc", sha256: "" },
        prompt_versions: first.prompt_version,
        models: first.models,
        passed,
        checks: report.checks,
        metrics: report.metrics,
        thresholds: report.thresholds,
        started_at: report.meta.started_at,
        finished_at: report.meta.finished_at,
        ...(opts.channel ? { channel: opts.channel } : {}),
        per_scenario: report.runs.map((r) => ({
          id: r.scenario_id,
          tags: r.tags,
          status: r.status,
          total: r.findings?.length ?? 0,
          correct: (r.findings ?? []).filter((f) => isCorrect(f.expected, f.risk_level)).length,
        })),
      });
      console.error(`Recorded in registry: ${item.pk} / ${item.sk}`);
    } else if (db) {
      console.error("Not recorded: no successful response to read the prompt versions from");
    }
  }
  process.exit(allOk ? 0 : 1);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
