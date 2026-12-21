import { useState } from "react";
import type { ReceivedEvent } from "../api";
import { Chip, money, Panel, RiskBadge, time } from "./ui";

interface Props {
  tenant: string;
  events: ReceivedEvent[] | undefined;
  error: string | null;
  loading: boolean;
  currentRunId: string | undefined;
  onRefresh: () => void;
}

/** What the tenant's own webhook endpoint received (the mock receiver stands in for the customer's system). */
export const Inbox = ({ tenant, events, error, loading, currentRunId, onRefresh }: Props) => {
  const [onlyRun, setOnlyRun] = useState(true);
  const shown = (events ?? []).filter((e) => !onlyRun || !currentRunId || e.event.run_id === currentRunId);

  return (
    <Panel
      title={
        <>
          Webhook inbox <span className="muted">· {tenant || "no tenant"}</span>
        </>
      }
      className="inbox"
      actions={
        <>
          <label className="check">
            <input type="checkbox" checked={onlyRun} onChange={(e) => setOnlyRun(e.target.checked)} disabled={!currentRunId} /> this run only
          </label>
          <button type="button" className="ghost" onClick={onRefresh} disabled={loading || !tenant}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </>
      }
    >
      <p className="muted small">
        Each tenant has its own endpoint and key. This view reads only {tenant || "the selected tenant"}'s events, so another tenant's alerts never show up here.
      </p>
      {error && <div className="error-box">{error}</div>}
      {!error && shown.length === 0 && (
        <p className="empty" data-testid="inbox-empty">
          {events === undefined ? "Not loaded yet." : onlyRun && currentRunId ? "No webhook events for this run (yet). Deliveries take a few seconds." : "No webhook events for this tenant."}
        </p>
      )}
      {shown.length > 0 && (
        <ul className="events" data-testid="inbox-events">
          {shown.map((e) => {
            const f = e.event.finding;
            const t = e.event.transaction;
            return (
              <li key={e.event_id} className={e.event.run_id === currentRunId ? "current" : ""}>
                <RiskBadge level={f.risk_level} />
                <div className="event-main">
                  <div>
                    {money(t.amount, t.currency)} · {t.merchant} <span className="muted">({t.customer_id})</span>
                  </div>
                  <div className="tx-sub mono">
                    event {e.event_id.slice(0, 12)}… · run {e.event.run_id.slice(0, 8)}… · received {time(e.received_at)}
                  </div>
                </div>
                <div className="chips">
                  <Chip tone={e.api_key_present ? "ok" : "warn"}>{e.api_key_present ? "api key ✓" : "no api key"}</Chip>
                  {!e.tenant_matches && <Chip tone="bad">tenant mismatch</Chip>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
};
