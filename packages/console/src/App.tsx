import { useCallback, useEffect, useRef, useState } from "react";
import { AnalyzeRequestSchema } from "@risk-monitor/contracts/schemas";
import { analyze, analyzeDirect, getReceived, getTargets, type ChannelChoice, type ReceivedEvent, type TargetId, type TargetInfo } from "./api";
import { SCENARIOS, toRequest, toRow, type Row } from "./batch";
import { BatchEditor } from "./components/BatchEditor";
import { History } from "./components/History";
import { Inbox } from "./components/Inbox";
import { Results, type Run } from "./components/Results";
import { Panel } from "./components/ui";
import type { HostedConfig, Session } from "./hosted";

const first = SCENARIOS.find((s) => s.id === "fraud-card-testing") ?? SCENARIOS[0];

export interface HostedProps {
  config: HostedConfig;
  session: Session;
  onSignOut: () => void;
  onExpired: () => void;
}

/** Hosted mode has one back end (the deployed API) and one tenant (the signed-in user's). */
const hostedTarget = (h: HostedProps): TargetInfo => ({
  id: "aws",
  label: `AWS (${h.config.region})`,
  available: h.session.tenant !== null,
  detail: h.session.tenant !== null ? h.config.apiUrl : `Signed in as ${h.session.username}, but ${h.session.tenantError}.`,
  tenants: h.session.tenant ? [h.session.tenant] : [],
});

export const App = ({ hosted }: { hosted?: HostedProps } = {}) => {
  const [targets, setTargets] = useState<TargetInfo[]>(() => (hosted ? [hostedTarget(hosted)] : []));
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [target, setTarget] = useState<TargetId>(hosted ? "aws" : "local");
  const [tenant, setTenant] = useState(hosted ? (hosted.session.tenant ?? "") : (first?.tenant ?? "acme-bank"));
  const [channel, setChannel] = useState<ChannelChoice>("");
  const [rows, setRows] = useState<Row[]>(() => first?.transactions.map(toRow) ?? []);
  const [scenarioId, setScenarioId] = useState(first?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<Run[]>([]);
  const [selected, setSelected] = useState<number>();
  const [inbox, setInbox] = useState<{ events?: ReceivedEvent[]; error: string | null; loading: boolean }>({ error: null, loading: false });
  const runSeq = useRef(0);
  const pollTimers = useRef<number[]>([]);

  const current = targets.find((t) => t.id === target);
  const tenants = current?.tenants ?? [];
  const run = runs.find((r) => r.id === selected);

  const loadTargets = useCallback(async () => {
    if (hosted) return; // nothing to discover: no local proxy
    try {
      const ts = await getTargets();
      setTargets(ts);
      setTargetsError(null);
      // Prefer a reachable back end on first load.
      setTarget((cur) => (ts.find((t) => t.id === cur)?.available ? cur : (ts.find((t) => t.available)?.id ?? cur)));
    } catch (err) {
      setTargetsError((err as Error).message);
    }
  }, [hosted]);
  useEffect(() => void loadTargets(), [loadTargets]);

  const refreshInbox = useCallback(async () => {
    if (hosted || !tenant || !current?.available) return; // hosted: receiver keys stay server-side
    setInbox((s) => ({ ...s, loading: true }));
    try {
      setInbox({ events: await getReceived(target, tenant), error: null, loading: false });
    } catch (err) {
      setInbox({ error: (err as Error).message, loading: false });
    }
  }, [hosted, target, tenant, current?.available]);

  // Switching tenant or back end shows that tenant's inbox, never the previous one's.
  useEffect(() => {
    setInbox({ error: null, loading: false });
    void refreshInbox();
  }, [refreshInbox]);

  useEffect(() => () => pollTimers.current.forEach(clearTimeout), []);

  const onAnalyze = async () => {
    const parsed = AnalyzeRequestSchema.safeParse(toRequest(rows));
    if (!parsed.success) return;
    setBusy(true);
    const id = ++runSeq.current;
    const base = { id, at: new Date(), target, tenant, channel, scenario: scenarioId, transactions: parsed.data.transactions };
    let outcome: Run["outcome"];
    try {
      if (hosted && hosted.session.expiresAt - 30_000 <= Date.now()) {
        setBusy(false);
        return hosted.onExpired();
      }
      outcome = hosted
        ? await analyzeDirect(hosted.config.apiUrl, hosted.session.accessToken, channel, toRequest(rows))
        : await analyze(target, tenant, channel, toRequest(rows));
    } catch (err) {
      outcome = { ok: false, status: 0, latency_ms: 0, error: (err as Error).message };
    }
    setRuns((rs) => [{ ...base, outcome }, ...rs].slice(0, 20));
    setSelected(id);
    setBusy(false);
    // Webhooks go through EventBridge on AWS: poll the inbox a few times.
    pollTimers.current.forEach(clearTimeout);
    if (!hosted && outcome.ok && outcome.response.notification.event_published) {
      pollTimers.current = [1500, 4000, 8000, 15000].map((d) => window.setTimeout(() => void refreshInbox(), d));
    }
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            ◆
          </span>
          <div>
            <h1>Risk Monitor console</h1>
            <p>Send transactions to the agent, read its verdict, and watch each tenant's webhook.</p>
          </div>
        </div>
        <div className="controls">
          {!hosted && (
            <label>
              Back end
              <select value={target} onChange={(e) => setTarget(e.target.value as TargetId)} data-testid="target-select">
                {(targets.length ? targets : [{ id: "local", label: "Local", available: false } as TargetInfo]).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                    {t.available ? "" : " (unavailable)"}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label title={hosted ? "Your tenant comes from your sign-in (Cognito group); the API enforces it." : undefined}>
            Tenant
            <select value={tenant} onChange={(e) => setTenant(e.target.value)} data-testid="tenant-select" disabled={!!hosted}>
              {(tenants.length ? tenants : [tenant]).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label title="QA tenants may pin a release ring per call; customer tenants always get the server-side default.">
            Release ring
            <select value={channel} onChange={(e) => setChannel(e.target.value as ChannelChoice)} data-testid="channel-select">
              <option value="">tenant default</option>
              <option value="stable">stable</option>
              <option value="canary">canary</option>
            </select>
          </label>
          <span className={`status ${current?.available ? "up" : "down"}`} title={current?.detail}>
            {current ? (current.available ? "connected" : "unavailable") : "…"}
          </span>
          {hosted ? (
            <>
              <span className="muted small" data-testid="signed-in-user">
                {hosted.session.username}
              </span>
              <button type="button" className="ghost" onClick={hosted.onSignOut} data-testid="signout">
                Sign out
              </button>
            </>
          ) : (
            <button type="button" className="ghost" onClick={() => void loadTargets()}>
              Reconnect
            </button>
          )}
        </div>
      </header>

      {targetsError && <div className="error-box banner">Console proxy error: {targetsError}</div>}
      {hosted && run && !run.outcome.ok && run.outcome.status === 401 && (
        <div className="warn-box banner">
          The API rejected your token.{" "}
          <button type="button" className="ghost" onClick={hosted.onExpired}>
            Sign in again
          </button>
        </div>
      )}
      {current && !current.available && <div className="warn-box banner">{current.label}: {current.detail}</div>}

      <main className="grid">
        <BatchEditor
          rows={rows}
          onRows={(r) => {
            setRows(r);
            setScenarioId(""); // edited by hand: no longer the fixture (loading a scenario sets it again right after)
          }}
          scenarioId={scenarioId}
          onScenario={(id, t) => {
            setScenarioId(id);
            if (!hosted && (tenants.length === 0 || tenants.includes(t))) setTenant(t);
          }}
          tenants={hosted ? [] : tenants /* hosted: any scenario's transactions, sent as your own tenant */}
          busy={busy || !current?.available}
          onAnalyze={() => void onAnalyze()}
        />
        <div className="right">
          <History runs={runs} selected={selected} onSelect={setSelected} />
          <Results run={run} />
        </div>
        {hosted ? (
          <Panel title="Webhook inbox" className="inbox">
            <p className="muted small" data-testid="inbox-hidden">
              Not available in the hosted console. Reading the webhook receiver needs each tenant's receiver key, and that key never
              goes to a browser. Webhook delivery is still visible per run: the result shows whether an event was published. To watch
              deliveries arrive, run the console locally (<span className="mono">npm run dev -w @risk-monitor/console</span>).
            </p>
          </Panel>
        ) : (
          <Inbox
            tenant={tenant}
            events={inbox.events}
            error={inbox.error}
            loading={inbox.loading}
            currentRunId={run?.outcome.ok ? run.outcome.response.run_id : undefined}
            onRefresh={() => void refreshInbox()}
          />
        )}
      </main>
    </div>
  );
};
