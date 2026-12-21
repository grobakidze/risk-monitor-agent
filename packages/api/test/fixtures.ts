import type { AgentInvocation, AnalyzeResponse, TenantProfile } from "@risk-monitor/contracts";

export const acme: TenantProfile = {
  tenant_id: "acme-bank",
  display_name: "Acme",
  client_ids: ["client-acme"],
  channel: "stable",
  notify_threshold: "high",
  merchant_watchlist: ["crypto"],
  allow_channel_override: false,
};
export const globex: TenantProfile = {
  tenant_id: "globex-pay",
  display_name: "Globex",
  client_ids: ["client-globex"],
  channel: "canary",
  notify_threshold: "review",
  merchant_watchlist: [],
  allow_channel_override: false,
};

export const txn = (id = "t-1", extra: Record<string, unknown> = {}) => ({
  transaction_id: id,
  customer_id: "cust-a1",
  amount: 42.5,
  merchant: "Tesco",
  timestamp: "2026-12-20T10:00:00Z",
  ...extra,
});

export const okResponse = (inv: AgentInvocation): AnalyzeResponse => ({
  run_id: inv.run_id,
  tenant_id: inv.tenant.tenant_id,
  prompt_version: { screen: "1.0.0", review: "1.0.0" },
  models: { screen: "stub", review: null },
  degraded: false,
  summary: {
    total: inv.transactions.length,
    flagged: 0,
    audited: 0,
    screener_misses: 0,
    review_incomplete: 0,
    highest_risk: "none",
    narrative: "ok",
  },
  findings: inv.transactions.map((t) => ({
    transaction_id: t.transaction_id,
    customer_id: t.customer_id,
    risk_level: "none",
    decided_by: "screen",
    review_status: "not_required",
    reasons: [],
    signals: [],
    blocked_input: false,
  })),
  notification: { attempted: false, event_published: false, event_ids: [] },
  timings_ms: { total: 1, screen: 1, review: 0 },
});
