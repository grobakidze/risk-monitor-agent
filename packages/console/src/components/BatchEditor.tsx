import { useMemo, useState } from "react";
import { MAX_BATCH } from "@risk-monitor/contracts/schemas";
import { blankRow, FIELDS, parseJson, SCENARIO_GROUPS, SCENARIOS, shiftToNow, toRequest, toRow, validate, type Field, type Row } from "../batch";
import { Panel } from "./ui";

const LABELS: Record<Field, string> = {
  transaction_id: "Txn ID",
  customer_id: "Customer",
  amount: "Amount",
  currency: "Ccy",
  merchant: "Merchant",
  timestamp: "Timestamp (ISO 8601)",
};

interface Props {
  rows: Row[];
  onRows: (rows: Row[]) => void;
  scenarioId: string;
  onScenario: (id: string, tenant: string) => void;
  tenants: string[];
  busy: boolean;
  onAnalyze: () => void;
}

export const BatchEditor = ({ rows, onRows, scenarioId, onScenario, tenants, busy, onAnalyze }: Props) => {
  const [mode, setMode] = useState<"table" | "json">("table");
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const issues = useMemo(() => validate(rows), [rows]);
  const scenario = SCENARIOS.find((s) => s.id === scenarioId);

  const fieldIssue = (row: number, field: Field) => issues.find((i) => i.row === row && i.field === field)?.message;
  const update = (key: number, field: Field, value: string) => onRows(rows.map((r) => (r.key === key ? { ...r, [field]: value } : r)));

  const openJson = () => {
    setJsonText(JSON.stringify(toRequest(rows), null, 2));
    setJsonError(null);
    setMode("json");
  };
  const applyJson = () => {
    try {
      onRows(parseJson(jsonText));
      setMode("table");
      setJsonError(null);
    } catch (err) {
      setJsonError((err as Error).message);
    }
  };

  const loadScenario = (id: string) => {
    const s = SCENARIOS.find((x) => x.id === id);
    if (!s) return;
    onRows(s.transactions.map(toRow));
    onScenario(s.id, s.tenant);
    setMode("table");
  };

  return (
    <Panel
      title="Transaction batch"
      className="batch"
      actions={
        <>
          <select aria-label="Load scenario" value={scenarioId} onChange={(e) => loadScenario(e.target.value)} data-testid="scenario-select">
            <option value="">Load a scenario…</option>
            {SCENARIO_GROUPS.map((g) => (
              <optgroup key={g.tag} label={g.label}>
                {SCENARIOS.filter((s) => s.tags.includes(g.tag)).map((s) => (
                  <option key={s.id} value={s.id} disabled={tenants.length > 0 && !tenants.includes(s.tenant)}>
                    {s.id} ({s.tenant})
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {mode === "table" ? (
            <button type="button" className="ghost" onClick={openJson}>
              Edit as JSON
            </button>
          ) : (
            <button type="button" className="ghost" onClick={() => setMode("table")}>
              Back to table
            </button>
          )}
        </>
      }
    >
      {scenario && <p className="scenario-desc">{scenario.description}</p>}

      {mode === "json" ? (
        <div className="json-mode">
          <textarea aria-label="Batch JSON" spellCheck={false} value={jsonText} onChange={(e) => setJsonText(e.target.value)} rows={18} />
          {jsonError && <p className="error-text">{jsonError}</p>}
          <button type="button" onClick={applyJson}>
            Apply JSON
          </button>
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="edit-table" data-testid="batch-table">
              <thead>
                <tr>
                  {FIELDS.map((f) => (
                    <th key={f}>{LABELS[f]}</th>
                  ))}
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.key}>
                    {FIELDS.map((f) => {
                      const err = fieldIssue(i, f);
                      return (
                        <td key={f} className={`col-${f}`}>
                          <input
                            aria-label={`${LABELS[f]} row ${i + 1}`}
                            className={err ? "invalid" : ""}
                            title={err}
                            value={r[f]}
                            inputMode={f === "amount" ? "decimal" : undefined}
                            onChange={(e) => update(r.key, f, e.target.value)}
                          />
                        </td>
                      );
                    })}
                    <td>
                      <button type="button" className="icon" aria-label={`Remove row ${i + 1}`} onClick={() => onRows(rows.filter((x) => x.key !== r.key))}>
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row-actions">
            <button type="button" className="ghost" disabled={rows.length >= MAX_BATCH} onClick={() => onRows([...rows, blankRow(rows)])}>
              + Add transaction
            </button>
            <button type="button" className="ghost" disabled={rows.length === 0} onClick={() => onRows(shiftToNow(rows))} title="Move dates forward by whole days so the batch ends today (time of day kept)">
              Shift dates to today
            </button>
            <button type="button" className="ghost" disabled={rows.length === 0} onClick={() => onRows([])}>
              Clear
            </button>
            <span className="muted">
              {rows.length}/{MAX_BATCH}
            </span>
          </div>
        </>
      )}

      {issues.length > 0 && mode === "table" && (
        <ul className="issues" data-testid="batch-issues">
          {issues.slice(0, 5).map((i, n) => (
            <li key={n}>
              {i.row !== undefined ? `Row ${i.row + 1}${i.field ? ` · ${i.field}` : ""}: ` : ""}
              {i.message}
            </li>
          ))}
          {issues.length > 5 && <li>…and {issues.length - 5} more</li>}
        </ul>
      )}

      <div className="analyze-bar">
        <button type="button" className="primary" disabled={busy || issues.length > 0 || mode === "json"} onClick={onAnalyze} data-testid="analyze">
          {busy ? "Analysing…" : "Analyse batch"}
        </button>
      </div>
    </Panel>
  );
};
