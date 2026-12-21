import type { Run } from "./Results";
import { ms, RiskBadge } from "./ui";

export const History = ({ runs, selected, onSelect }: { runs: Run[]; selected: number | undefined; onSelect: (id: number) => void }) =>
  runs.length === 0 ? null : (
    <nav className="history" aria-label="Runs this session">
      {runs.map((r) => (
        <button key={r.id} type="button" className={r.id === selected ? "active" : ""} onClick={() => onSelect(r.id)}>
          {r.outcome.ok ? <RiskBadge level={r.outcome.response.summary.highest_risk} /> : <span className="badge risk-error">{r.outcome.status || "err"}</span>}
          <span className="h-label">{r.scenario || "custom batch"}</span>
          <span className="muted">
            {r.tenant} · {r.target}
            {r.channel ? `/${r.channel}` : ""} · {ms(r.outcome.latency_ms)}
          </span>
        </button>
      ))}
    </nav>
  );
