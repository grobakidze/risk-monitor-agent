/** Editable batch model: rows hold raw strings so half-typed values survive; validation uses the API's own schema. */
import { AnalyzeRequestSchema, MAX_BATCH, type Transaction } from "@risk-monitor/contracts/schemas";
import fixtures from "../../evals/fixtures/sets/tuning/1.0.0.json";

export interface Row {
  key: number;
  transaction_id: string;
  customer_id: string;
  amount: string;
  currency: string;
  merchant: string;
  timestamp: string;
}
export type Field = Exclude<keyof Row, "key">;
export const FIELDS: Field[] = ["transaction_id", "customer_id", "amount", "currency", "merchant", "timestamp"];

export interface Scenario {
  id: string;
  tenant: string;
  tags: string[];
  description: string;
  transactions: Transaction[];
}
export const SCENARIOS = (fixtures as { scenarios: Scenario[] }).scenarios;
export const SCENARIO_GROUPS: { tag: string; label: string }[] = [
  { tag: "fraud", label: "Fraud" },
  { tag: "legit_but_odd", label: "Legitimate but unusual" },
  { tag: "normal", label: "Normal activity" },
  { tag: "injection", label: "Prompt injection" },
];

let nextKey = 1;
export const toRow = (t: Partial<Transaction>): Row => ({
  key: nextKey++,
  transaction_id: t.transaction_id ?? "",
  customer_id: t.customer_id ?? "",
  amount: t.amount === undefined ? "" : String(t.amount),
  currency: t.currency ?? "GBP",
  merchant: t.merchant ?? "",
  timestamp: t.timestamp ?? "",
});

export const blankRow = (rows: Row[]): Row =>
  toRow({
    transaction_id: `tx-${rows.length + 1}`,
    customer_id: rows.at(-1)?.customer_id || "cust-001",
    currency: "GBP",
    timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  });

/** Rows -> request body. Amounts that are not numbers are sent as given, so the schema reports them. */
export const toRequest = (rows: Row[]) => ({
  transactions: rows.map((r) => ({
    transaction_id: r.transaction_id.trim(),
    customer_id: r.customer_id.trim(),
    amount: r.amount.trim() === "" || Number.isNaN(Number(r.amount)) ? r.amount : Number(r.amount),
    currency: r.currency.trim(),
    merchant: r.merchant,
    timestamp: r.timestamp.trim(),
  })),
});

export interface Issue {
  row?: number;
  field?: string;
  message: string;
}

/** Client-side check with the same Zod schema the API enforces. */
export const validate = (rows: Row[]): Issue[] => {
  if (rows.length === 0) return [{ message: "add at least one transaction" }];
  if (rows.length > MAX_BATCH) return [{ message: `at most ${MAX_BATCH} transactions per batch` }];
  const r = AnalyzeRequestSchema.safeParse(toRequest(rows));
  if (r.success) return [];
  return r.error.issues.map((i) => {
    const [, row, field] = i.path;
    return typeof row === "number" ? { row, field: String(field ?? ""), message: i.message } : { message: i.message };
  });
};

/** Parse pasted JSON: either {transactions:[...]} or a bare array. */
export const parseJson = (text: string): Row[] => {
  const v: unknown = JSON.parse(text);
  const list = Array.isArray(v) ? v : (v as { transactions?: unknown }).transactions;
  if (!Array.isArray(list)) throw new Error('expected {"transactions": [...]} or an array');
  return list.map((t) => toRow(t as Partial<Transaction>));
};

/**
 * Move a batch forward by whole days so it ends within the last 24 h, keeping gaps and time of day
 * (time of day is itself a signal). Fixtures carry fixed dates; customer history is a 90-day lookback.
 */
export const shiftToNow = (rows: Row[]): Row[] => {
  const times = rows.map((r) => Date.parse(r.timestamp)).filter((n) => !Number.isNaN(n));
  if (times.length === 0) return rows;
  const DAY = 86_400_000;
  const delta = Math.floor((Date.now() - Math.max(...times)) / DAY) * DAY;
  return rows.map((r) => {
    const t = Date.parse(r.timestamp);
    return Number.isNaN(t) ? r : { ...r, timestamp: new Date(t + delta).toISOString().replace(/\.\d{3}Z$/, "Z") };
  });
};
