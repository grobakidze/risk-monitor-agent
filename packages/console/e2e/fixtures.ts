/** Mocked /api for deterministic UI tests. Bodies are typed with the real contracts, so drift fails typecheck. */
import type { Page, Request } from "@playwright/test";
import type { AnalyzeResponse, RiskDetectedEvent, Transaction } from "@risk-monitor/contracts/schemas";

export const TARGETS = {
  targets: [
    { id: "local", label: "Local (docker compose)", available: true, detail: "http://localhost:3000", tenants: ["acme-bank", "globex-pay"] },
    { id: "aws", label: "AWS (RiskMonitorStack, eu-west-2)", available: true, detail: "example.execute-api", tenants: ["acme-bank", "globex-pay"] },
  ],
};

export const RUN_ID = "run_test_0001";

export const analyzeResponse = (tenant: string, txs: Transaction[], over: Partial<AnalyzeResponse> = {}): AnalyzeResponse => {
  const big = txs.reduce((a, b) => (b.amount > a.amount ? b : a));
  return {
    run_id: RUN_ID,
    tenant_id: tenant,
    prompt_version: { screen: "1.0.0", review: "1.0.0" },
    models: { screen: "amazon.nova-lite-v1:0", review: "amazon.nova-pro-v1:0" },
    degraded: false,
    summary: {
      total: txs.length,
      flagged: 1,
      audited: 0,
      screener_misses: 0,
      review_incomplete: 0,
      highest_risk: "high",
      narrative: `Reviewed ${txs.length} transactions: 1 high.`,
    },
    findings: txs.map((t) => ({
      transaction_id: t.transaction_id,
      customer_id: t.customer_id,
      risk_level: t === big ? "high" : "none",
      decided_by: t === big ? "review" : "screen",
      review_status: t === big ? "complete" : "not_required",
      reasons: t === big ? ["Large purchase straight after a burst of tiny charges at a new merchant"] : [],
      signals: t === big ? ["amount_outlier", "velocity"] : [],
      blocked_input: false,
    })),
    notification: { attempted: true, event_published: true, event_ids: [`evt_${big.transaction_id}`] },
    timings_ms: { total: 4200, screen: 1200, review: 2900 },
    ...over,
  };
};

export const receivedFor = (tenant: string, resp: AnalyzeResponse, txs: Transaction[]) => ({
  tenant_id: tenant,
  count: 1,
  events: resp.findings
    .filter((f) => f.risk_level === "high")
    .map((f) => {
      const event: RiskDetectedEvent = {
        event_id: `evt_${f.transaction_id}`,
        tenant_id: tenant,
        run_id: resp.run_id,
        prompt_version: resp.prompt_version,
        occurred_at: "2026-12-21T12:00:00.000Z",
        finding: f,
        transaction: txs.find((t) => t.transaction_id === f.transaction_id)!,
      };
      return { event_id: event.event_id, received_at: "2026-12-21T12:00:01.000Z", api_key_present: true, tenant_matches: true, event };
    }),
});

export interface MockApi {
  analyzeCalls: { url: URL; body: { transactions: Transaction[] } }[];
  receivedTenants: string[];
  /** Every request the page made, to prove nothing leaves for a third party. */
  requests: Request[];
}

export const mockApi = async (
  page: Page,
  opts: { analyze?: (tenant: string, txs: Transaction[]) => { status: number; body: unknown } } = {},
): Promise<MockApi> => {
  const api: MockApi = { analyzeCalls: [], receivedTenants: [], requests: [] };
  const lastByTenant = new Map<string, { resp: AnalyzeResponse; txs: Transaction[] }>();
  page.on("request", (r) => api.requests.push(r));

  await page.route("**/api/targets", (r) => r.fulfill({ json: TARGETS }));
  await page.route("**/api/analyze?*", async (r) => {
    const url = new URL(r.request().url());
    const body = r.request().postDataJSON() as { transactions: Transaction[] };
    api.analyzeCalls.push({ url, body });
    const tenant = url.searchParams.get("tenant")!;
    const custom = opts.analyze?.(tenant, body.transactions);
    if (custom) return r.fulfill({ json: { status: custom.status, latency_ms: 42, body: custom.body } });
    const resp = analyzeResponse(tenant, body.transactions);
    lastByTenant.set(tenant, { resp, txs: body.transactions });
    return r.fulfill({ json: { status: 200, latency_ms: 4300, body: resp } });
  });
  await page.route("**/api/received?*", (r) => {
    const tenant = new URL(r.request().url()).searchParams.get("tenant")!;
    api.receivedTenants.push(tenant);
    const last = lastByTenant.get(tenant);
    const body = last ? receivedFor(tenant, last.resp, last.txs) : { tenant_id: tenant, count: 0, events: [] };
    return r.fulfill({ json: { status: 200, latency_ms: 30, body } });
  });
  return api;
};
