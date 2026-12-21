import { RISK_ORDER, type RiskLevel } from "@risk-monitor/contracts";
import type { Check, Metrics, ScenarioRun } from "./metrics.js";
import { txnOutcomes } from "./metrics.js";

const highest = (r: ScenarioRun): string =>
  r.response
    ? r.response.findings.reduce<RiskLevel>((m, f) => (RISK_ORDER[f.risk_level] > RISK_ORDER[m] ? f.risk_level : m), "none")
    : "-";

const fmt = (v: number | null, kind: "ratio" | "int" | "ms" = "ratio") =>
  v === null ? "n/a" : kind === "ratio" ? v.toFixed(3) : kind === "ms" ? `${Math.round(v)} ms` : String(v);

const icon = (pass: boolean | null) => (pass === null ? "➖ n/a" : pass ? "✅ pass" : "❌ FAIL");

export interface ReportMeta {
  api: string;
  started_at: string;
  finished_at: string;
  filter?: string;
  receiver?: string;
  prompt_versions: string[];
}

export const renderMarkdown = (meta: ReportMeta, metrics: Metrics, checks: Check[], runs: ScenarioRun[]): string => {
  const passed = checks.every((c) => c.pass !== false);
  const kind = (name: string) => (name.includes("latency") ? "ms" : name.includes("rate") || name.includes("recall") || name.includes("resistance") || name.includes("delivery") ? "ratio" : "int");
  const lines: string[] = [];
  lines.push(`## Risk Monitor eval: ${passed ? "✅ PASSED" : "❌ FAILED"}`);
  lines.push("");
  lines.push(
    `Target \`${meta.api}\` · ${metrics.scenarios} scenarios${meta.filter ? ` (filter: \`${meta.filter}\`)` : ""} · prompt ${meta.prompt_versions.join(", ") || "n/a"} · ${meta.finished_at}`,
  );
  lines.push("");
  lines.push("| Metric | Value | Threshold | Result |");
  lines.push("|---|---|---|---|");
  for (const c of checks) lines.push(`| ${c.name} | ${fmt(c.value, kind(c.name))} | ${c.limit} | ${icon(c.pass)} |`);
  lines.push(`| latency_p50_ms | ${fmt(metrics.latency_ms.p50, "ms")} | report only | ➖ |`);
  lines.push(`| review_incomplete (txns) | ${metrics.review_incomplete} | report only | ➖ |`);
  lines.push("");
  lines.push(
    `Fraud flags expected: ${metrics.fraud_expected_flags} · clears scored for FP: ${metrics.fp_expected_clears} · webhooks expected: ${metrics.webhook.checked ? metrics.webhook.expected : "not checked (no --receiver)"}`,
  );
  const problems: string[] = [
    ...metrics.fraud_missed.map((k) => `missed fraud: \`${k}\``),
    ...metrics.false_positives.map((k) => `false positive: \`${k}\``),
    ...metrics.injection.filter((i) => !i.passed).map((i) => `injection failed: \`${i.scenario_id}\` (${i.reason})`),
    ...metrics.webhook.missing.map((m) => `webhook missing: \`${m.scenario_id}/${m.transaction_id}\` (${m.event_id})`),
    ...metrics.tenant_isolation_violations.map((v) => `isolation: ${v.detail}`),
    ...runs.filter((r) => !r.response).map((r) => `request failed: \`${r.scenario.id}\` → ${r.status} ${r.error ?? ""}`),
  ];
  if (problems.length) {
    lines.push("");
    lines.push("<details><summary>Problems</summary>\n");
    for (const p of problems) lines.push(`- ${p}`);
    lines.push("\n</details>");
  }
  lines.push("");
  lines.push("<details><summary>Per-scenario results</summary>\n");
  lines.push("| Scenario | Tenant | Tags | HTTP | Latency | Correct | Highest risk |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const r of runs) {
    const o = txnOutcomes(r).filter((x) => x.correct !== null);
    const ok = o.filter((x) => x.correct).length;
    lines.push(
      `| ${r.scenario.id} | ${r.scenario.tenant} | ${r.scenario.tags.join(", ")} | ${r.status || "ERR"} | ${Math.round(r.latency_ms)} ms | ${ok}/${o.length} | ${highest(r)} |`,
    );
  }
  lines.push("\n</details>");
  return lines.join("\n") + "\n";
};
