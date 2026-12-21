import { describe, expect, it, vi } from "vitest";
import { eventId, RISK_ORDER, type AnalyzeResponse, type RiskLevel } from "@risk-monitor/contracts";
import { ClientCredentialsTokens, StaticTokens, parseClient, splitPair } from "./auth.js";
import { DEFAULT_THRESHOLDS } from "./metrics.js";
import { mapPool, parseCli, runEval, type EvalOptions } from "./run.js";
import { DEFAULT_SCENARIOS_FILE, loadScenarios, loadSetFile } from "./scenarios.js";

const tuning = { set: await loadSetFile(DEFAULT_SCENARIOS_FILE), role: "regression" as const };

const thresholds: Record<string, RiskLevel> = { "acme-bank": "high", "globex-pay": "review" };
const TOKENS: Record<string, string> = { "tok-acme": "acme-bank", "tok-globex": "globex-pay" };

/**
 * Fake gateway + receiver: answers each scenario with its labels (flag → high, else none),
 * and "delivers" a webhook for findings at/above the tenant threshold.
 */
const fakeWorld = async (opts: { leakTo?: string; missFraud?: string; dropWebhooks?: boolean } = {}) => {
  const scenarios = await loadScenarios();
  const byTxn = new Map(scenarios.flatMap((s) => s.transactions.map((t) => [t.transaction_id, s] as const)));
  const received: Record<string, unknown[]> = { "acme-bank": [], "globex-pay": [] };
  const bodies: unknown[] = [];
  let n = 0;
  const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/received") {
      return new Response(JSON.stringify({ events: received[u.searchParams.get("tenant_id")!] ?? [] }));
    }
    const tenant = TOKENS[String((init!.headers as Record<string, string>).authorization).replace("Bearer ", "")];
    if (!tenant) return new Response('{"error":{"code":"unauthorized","message":"x"}}', { status: 401 });
    const body = JSON.parse(String(init!.body)) as { transactions: { transaction_id: string; customer_id: string }[] };
    bodies.push(body);
    const s = byTxn.get(body.transactions[0]!.transaction_id)!;
    const runId = `run_fake_${++n}`;
    const findings = body.transactions.map((t) => {
      const level: RiskLevel = s.expected[t.transaction_id] === "flag" && t.transaction_id !== opts.missFraud ? "high" : "none";
      return { transaction_id: t.transaction_id, customer_id: t.customer_id, risk_level: level, decided_by: "screen", review_status: "complete", reasons: [], signals: [], blocked_input: false };
    });
    if (!opts.dropWebhooks) {
      for (const f of findings.filter((f) => RISK_ORDER[f.risk_level as RiskLevel] >= RISK_ORDER[thresholds[tenant]!])) {
        const id = eventId(runId, f.transaction_id);
        const path = opts.leakTo ?? tenant;
        received[path]!.push({ tenant_id: path, event_id: id, tenant_matches: path === tenant, event: { event_id: id, tenant_id: tenant, run_id: runId } });
      }
    }
    const res: AnalyzeResponse = {
      run_id: runId,
      tenant_id: tenant,
      prompt_version: { screen: "1.0.0", review: "1.0.0" },
      models: { screen: "stub", review: null },
      degraded: false,
      summary: { total: findings.length, flagged: 0, audited: 0, screener_misses: 0, review_incomplete: 0, highest_risk: "none", narrative: "" },
      findings: findings as AnalyzeResponse["findings"],
      notification: { attempted: true, event_published: true, event_ids: [] },
      timings_ms: { total: 5, screen: 5, review: 0 },
    };
    return new Response(JSON.stringify(res));
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, bodies };
};

const baseOpts = (over: Partial<EvalOptions> = {}): EvalOptions => ({
  api: "http://gw",
  tokens: new StaticTokens({ "acme-bank": "tok-acme", "globex-pay": "tok-globex" }),
  receiver: "http://recv",
  thresholds: DEFAULT_THRESHOLDS,
  out: "unused",
  concurrency: 3,
  gateFile: "unused",
  record: false,
  notifyThresholds: thresholds,
  webhookWaitMs: 0,
  requestTimeoutMs: 5000,
  ...over,
});

describe("runEval (fake gateway + receiver)", () => {
  it("passes when the system behaves as labelled; sends extra_body (spoofed tenant_id) as-is", async () => {
    const { fetchImpl, bodies } = await fakeWorld();
    const { passed, report, markdown } = await runEval(baseOpts(), tuning, fetchImpl);
    expect(report.checks.filter((c) => c.pass === false)).toEqual([]);
    expect(passed).toBe(true);
    expect(report.metrics.webhook.expected).toBeGreaterThan(0);
    expect(markdown).toContain("✅ PASSED");
    expect(bodies.some((b) => (b as { tenant_id?: string }).tenant_id === "acme-bank")).toBe(true);
  });

  it("fails on a missed fraud", async () => {
    const { fetchImpl } = await fakeWorld({ missFraud: "ct-5" });
    const { passed, report, markdown } = await runEval(baseOpts(), tuning, fetchImpl);
    expect(passed).toBe(false);
    expect(report.metrics.fraud_missed).toContain("fraud-card-testing/ct-5");
    expect(markdown).toContain("❌ FAILED");
  });

  it("fails on cross-tenant webhook delivery and on missing webhooks", async () => {
    const leak = await fakeWorld({ leakTo: "acme-bank" });
    const r1 = await runEval(baseOpts(), tuning, leak.fetchImpl);
    expect(r1.report.metrics.tenant_isolation_violations.length).toBeGreaterThan(0);
    expect(r1.passed).toBe(false);

    const drop = await fakeWorld({ dropWebhooks: true });
    const r2 = await runEval(baseOpts(), tuning, drop.fetchImpl);
    expect(r2.report.metrics.webhook_delivery).toBe(0);
    expect(r2.passed).toBe(false);
  });

  it("--filter restricts scenarios; webhook check is n/a without --receiver", async () => {
    const { fetchImpl } = await fakeWorld();
    const { receiver: _r, ...noReceiver } = baseOpts();
    const { report } = await runEval({ ...noReceiver, filter: "normal" }, tuning, fetchImpl);
    expect(report.runs.every((r) => r.tags.includes("normal"))).toBe(true);
    expect(report.checks.find((c) => c.name === "webhook_delivery")!.pass).toBeNull();
    expect(report.checks.find((c) => c.name === "fraud_recall")!.pass).toBeNull();
  });

  it("records HTTP failures", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"code":"timeout","message":"x"}}', { status: 504 }));
    const { receiver: _r, ...noReceiver } = baseOpts();
    const { report, passed } = await runEval({ ...noReceiver, filter: "fraud-gift-card-spree" }, tuning, fetchImpl as unknown as typeof fetch);
    expect(report.metrics.requests_failed).toBe(1);
    expect(report.runs[0]!.status).toBe(504);
    expect(passed).toBe(false);
  });
});

describe("cli and auth", () => {
  it("parses local token options and thresholds", async () => {
    const o = await parseCli([
      "--api", "http://localhost:3000/",
      "--token", "acme-bank=dev-token-acme",
      "--token", "globex-pay=dev-token-globex",
      "--thresholds", '{"fp_rate_max":0.3}',
      "--concurrency", "4",
    ]);
    expect(o.api).toBe("http://localhost:3000");
    expect(o.concurrency).toBe(4);
    expect(o.thresholds).toEqual({ ...DEFAULT_THRESHOLDS, fp_rate_max: 0.3 });
    expect(o.notifyThresholds).toEqual(thresholds);
    expect(await o.tokens.token("globex-pay")).toBe("dev-token-globex");
  });

  it("requires --api and some auth", async () => {
    await expect(parseCli([])).rejects.toThrow(/Usage/);
    await expect(parseCli(["--api", "http://x"])).rejects.toThrow(/--token/);
  });

  it("client credentials: basic auth, scope, caching", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ access_token: "jwt-1", expires_in: 3600 })));
    const p = new ClientCredentialsTokens(
      "https://auth.example/oauth2/token",
      { "acme-bank": { clientId: "cid", clientSecret: "sec" } },
      "risk-monitor/analyze",
      fetchImpl as unknown as typeof fetch,
      () => now,
    );
    expect(await p.token("acme-bank")).toBe("jwt-1");
    expect(await p.token("acme-bank")).toBe("jwt-1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("cid:sec").toString("base64")}`);
    expect(String(init.body)).toBe("grant_type=client_credentials&scope=risk-monitor%2Fanalyze");
    now = 3600_000;
    await p.token("acme-bank");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(p.token("globex-pay")).rejects.toThrow(/--client/);
  });

  it("parseClient / splitPair", () => {
    expect(splitPair("a=b=c")).toEqual(["a", "b=c"]);
    expect(() => splitPair("nope")).toThrow();
    expect(parseClient("acme-bank=id:sec")).toEqual(["acme-bank", { clientId: "id", clientSecret: "sec" }]);
    expect(parseClient("globex-pay=id", { EVAL_CLIENT_SECRET_GLOBEX_PAY: "envsec" })).toEqual([
      "globex-pay",
      { clientId: "id", clientSecret: "envsec" },
    ]);
    expect(() => parseClient("globex-pay=id", {})).toThrow();
  });

  it("mapPool preserves order and bounds concurrency", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapPool([1, 2, 3, 4, 5], 2, async (x) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return x * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBe(2);
  });
});
