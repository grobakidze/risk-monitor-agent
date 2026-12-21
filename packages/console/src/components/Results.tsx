import { RISK_ORDER, type AnalyzeResponse, type Transaction } from "@risk-monitor/contracts/schemas";
import type { AnalyzeOutcome } from "../api";
import { Chip, money, ms, Panel, RiskBadge, Stat, time } from "./ui";

export interface Run {
  id: number;
  at: Date;
  target: string;
  tenant: string;
  channel: string;
  scenario: string;
  transactions: Transaction[];
  outcome: AnalyzeOutcome;
}

const DECIDED_BY: Record<string, string> = {
  screen: "Screen (stage 1)",
  review: "Review (stage 2)",
  audit: "Audit sample",
  signals_only: "Signals only (LLM unavailable)",
  guardrail: "Guardrail",
};

const Meta = ({ r, run }: { r: AnalyzeResponse; run: Run }) => (
  <dl className="meta">
    <div>
      <dt>Run</dt>
      <dd className="mono">{r.run_id}</dd>
    </div>
    <div>
      <dt>Tenant</dt>
      <dd>{r.tenant_id}</dd>
    </div>
    <div>
      <dt>Target / ring</dt>
      <dd>
        {run.target} · {run.channel || "tenant default"}
      </dd>
    </div>
    <div>
      <dt>Prompts</dt>
      <dd className="mono">
        screen {r.prompt_version.screen} · review {r.prompt_version.review}
      </dd>
    </div>
    <div>
      <dt>Models</dt>
      <dd className="mono">
        {r.models.screen}
        {r.models.review ? ` → ${r.models.review}` : ""}
      </dd>
    </div>
    <div>
      <dt>Timings</dt>
      <dd>
        total {ms(r.timings_ms.total)} · screen {ms(r.timings_ms.screen)} · review {ms(r.timings_ms.review)}
      </dd>
    </div>
  </dl>
);

export const Results = ({ run }: { run: Run | undefined }) => {
  if (!run) {
    return (
      <Panel title="Result" className="results">
        <p className="empty">Load a scenario or enter transactions, then select Analyse batch. The verdict, the reasons and the webhook events appear here.</p>
      </Panel>
    );
  }
  const o = run.outcome;
  if (!o.ok) {
    return (
      <Panel title="Result" className="results">
        <div className="error-box" data-testid="result-error">
          <strong>HTTP {o.status || "—"}</strong> {o.error}
          {o.details !== undefined && <pre>{JSON.stringify(o.details, null, 2)}</pre>}
        </div>
      </Panel>
    );
  }
  const r = o.response;
  const txById = new Map(run.transactions.map((t) => [t.transaction_id, t]));
  const findings = r.findings.slice().sort((a, b) => RISK_ORDER[b.risk_level] - RISK_ORDER[a.risk_level]);
  const n = r.notification;

  return (
    <Panel title="Result" className="results" actions={<span className="muted">round trip {ms(o.latency_ms)}</span>}>
      {r.degraded && (
        <div className="warn-box">Degraded mode: the LLM was unavailable, so these verdicts come from the deterministic signals only.</div>
      )}
      <div className="stats" data-testid="summary">
        <Stat label="Highest risk" value={<RiskBadge level={r.summary.highest_risk} />} />
        <Stat label="Flagged" value={`${r.summary.flagged} / ${r.summary.total}`} tone={r.summary.flagged ? "hot" : ""} />
        <Stat label="Audited" value={r.summary.audited} />
        <Stat label="Screener misses" value={r.summary.screener_misses} tone={r.summary.screener_misses ? "hot" : ""} />
        <Stat
          label="Webhook"
          value={n.event_published ? `${n.event_ids.length} sent` : n.attempted ? "failed" : "not needed"}
          tone={n.attempted && !n.event_published ? "hot" : ""}
        />
      </div>
      <p className="narrative" data-testid="narrative">
        {r.summary.narrative}
      </p>
      {n.error && <div className="error-box">Notification error: {n.error}</div>}

      <div className="table-wrap">
        <table className="findings" data-testid="findings">
          <thead>
            <tr>
              <th>Risk</th>
              <th>Transaction</th>
              <th>Why</th>
              <th>Decided by</th>
            </tr>
          </thead>
          <tbody>
            {findings.map((f) => {
              const t = txById.get(f.transaction_id);
              return (
                <tr key={f.transaction_id} className={`row-${f.risk_level}`}>
                  <td>
                    <RiskBadge level={f.risk_level} />
                  </td>
                  <td>
                    <div className="tx-main">{t ? `${money(t.amount, t.currency)} · ${t.merchant}` : f.transaction_id}</div>
                    <div className="tx-sub mono">
                      {f.transaction_id} · {f.customer_id}
                      {t ? ` · ${time(t.timestamp)}` : ""}
                    </div>
                  </td>
                  <td>
                    {f.reasons.length > 0 ? (
                      <ul className="reasons">
                        {f.reasons.map((x, i) => (
                          <li key={i}>{x}</li>
                        ))}
                      </ul>
                    ) : (
                      <span className="muted">—</span>
                    )}
                    <div className="chips">
                      {f.signals.map((s) => (
                        <Chip key={s} tone="info">
                          {s.replace(/_/g, " ")}
                        </Chip>
                      ))}
                      {f.blocked_input && <Chip tone="bad">guardrail blocked input</Chip>}
                    </div>
                  </td>
                  <td>
                    <div>{DECIDED_BY[f.decided_by] ?? f.decided_by}</div>
                    {f.review_status !== "not_required" && (
                      <Chip tone={f.review_status === "complete" ? "ok" : "warn"}>review {f.review_status}</Chip>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Meta r={r} run={run} />
    </Panel>
  );
};
