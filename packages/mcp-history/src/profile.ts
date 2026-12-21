import type { CustomerProfile } from "@risk-monitor/contracts";
import type { HistoryRecord } from "./repo.js";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Linear-interpolated percentile on a sorted array (p in [0,1]). */
export const percentile = (sorted: number[], p: number): number | null => {
  if (sorted.length === 0) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  return round2(a + (b - a) * (idx - lo));
};

/**
 * Hours that make up at least 10% of the customer's activity (min 1 transaction),
 * so one-off late-night purchases don't count as "usual".
 */
const usualHours = (records: HistoryRecord[]): number[] => {
  const counts = new Map<number, number>();
  for (const r of records) {
    const h = new Date(r.timestamp).getUTCHours();
    counts.set(h, (counts.get(h) ?? 0) + 1);
  }
  const min = Math.max(1, Math.ceil(records.length * 0.1));
  return [...counts.entries()].filter(([, c]) => c >= min).map(([h]) => h).sort((a, b) => a - b);
};

export const computeProfile = (customerId: string, records: HistoryRecord[]): CustomerProfile => {
  const amounts = records.map((r) => r.amount).sort((a, b) => a - b);
  const merchants = new Map<string, string>();
  for (const r of records) {
    const k = r.merchant.trim().toLowerCase();
    if (!merchants.has(k)) merchants.set(k, r.merchant.trim());
  }
  const first = records.reduce<string | null>(
    (min, r) => (min === null || Date.parse(r.timestamp) < Date.parse(min) ? r.timestamp : min),
    null,
  );
  return {
    customer_id: customerId,
    transaction_count: records.length,
    median_amount: percentile(amounts, 0.5),
    p95_amount: percentile(amounts, 0.95),
    known_merchants: [...merchants.values()].sort(),
    usual_hours_utc: usualHours(records),
    first_seen: first,
  };
};
