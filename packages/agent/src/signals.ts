/**
 * Deterministic risk signals: pure functions over the batch, config thresholds and (optional) customer history.
 * Each signal carries human-readable evidence that the LLM and the policy gate can cite.
 */
import type { AppConfig, CustomerProfile, Signal, SignalName, TenantContext, Transaction } from "@risk-monitor/contracts";

export type SignalConfig = AppConfig["signals"];
export type ProfileMap = ReadonlyMap<string, CustomerProfile>;

export const fmtMoney = (amount: number, currency: string) => {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
};

const ts = (t: Transaction) => Date.parse(t.timestamp);
const hourUtc = (t: Transaction) => new Date(t.timestamp).getUTCHours();
const hhmm = (t: Transaction) => new Date(t.timestamp).toISOString().slice(11, 16);
const norm = (s: string) => s.trim().toLowerCase();
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const byCustomer = (txns: Transaction[]) => {
  const m = new Map<string, Transaction[]>();
  for (const t of txns) m.set(t.customer_id, [...(m.get(t.customer_id) ?? []), t]);
  for (const list of m.values()) list.sort((a, b) => ts(a) - ts(b));
  return m;
};
const hasHistory = (p: CustomerProfile | undefined): p is CustomerProfile => !!p && p.transaction_count > 0;

/** Amount far above the customer's historical median (or, without history, the median of their other batch txns). */
export const amountOutlier = (txns: Transaction[], cfg: SignalConfig, profiles: ProfileMap): Signal[] => {
  const out: Signal[] = [];
  const groups = byCustomer(txns);
  for (const t of txns) {
    const p = profiles.get(t.customer_id);
    let base: number | null = null;
    let source = "";
    if (hasHistory(p) && p.transaction_count >= 3 && p.median_amount) {
      base = p.median_amount;
      source = "customer median";
    } else {
      const others = (groups.get(t.customer_id) ?? []).filter((o) => o !== t).map((o) => o.amount);
      if (others.length >= 3) {
        base = median(others);
        source = "median of customer's other transactions in batch";
      }
    }
    if (base && base > 0 && t.amount >= cfg.amount_outlier_multiple * base) {
      out.push({
        transaction_id: t.transaction_id,
        name: "amount_outlier",
        detail: `${(t.amount / base).toFixed(1)}x ${source} (${fmtMoney(base, t.currency)})`,
      });
    }
  }
  return out;
};

/** Many transactions for one customer within the velocity window. Flags every txn inside such a window. */
export const velocity = (txns: Transaction[], cfg: SignalConfig): Signal[] => {
  const windowMs = cfg.velocity_window_minutes * 60_000;
  const flagged = new Map<string, number>();
  for (const list of byCustomer(txns).values()) {
    let start = 0;
    for (let end = 0; end < list.length; end++) {
      while (ts(list[end]!) - ts(list[start]!) > windowMs) start++;
      const count = end - start + 1;
      if (count >= cfg.velocity_count) {
        for (let i = start; i <= end; i++) {
          const id = list[i]!.transaction_id;
          flagged.set(id, Math.max(flagged.get(id) ?? 0, count));
        }
      }
    }
  }
  return txns
    .filter((t) => flagged.has(t.transaction_id))
    .map((t) => ({
      transaction_id: t.transaction_id,
      name: "velocity" as const,
      detail: `${flagged.get(t.transaction_id)} transactions for this customer within ${cfg.velocity_window_minutes} min`,
    }));
};

/** Same customer + merchant + amount within the duplicate window. Flags the later transaction(s). */
export const duplicate = (txns: Transaction[], cfg: SignalConfig): Signal[] => {
  const windowMs = cfg.duplicate_window_minutes * 60_000;
  const out: Signal[] = [];
  for (const list of byCustomer(txns).values()) {
    for (let i = 0; i < list.length; i++) {
      const t = list[i]!;
      const prior = list
        .slice(0, i)
        .find((o) => norm(o.merchant) === norm(t.merchant) && o.amount === t.amount && o.currency === t.currency && ts(t) - ts(o) <= windowMs);
      if (prior) {
        const mins = Math.round((ts(t) - ts(prior)) / 60_000);
        out.push({
          transaction_id: t.transaction_id,
          name: "duplicate",
          detail: `same merchant and amount (${fmtMoney(t.amount, t.currency)}) as ${prior.transaction_id} ${mins} min earlier`,
        });
      }
    }
  }
  return out;
};

/** In the configured unusual hours, unless the customer's history shows they're normally active then. */
export const unusualHour = (txns: Transaction[], cfg: SignalConfig, profiles: ProfileMap): Signal[] =>
  txns.flatMap((t) => {
    const h = hourUtc(t);
    if (!cfg.unusual_hours_utc.includes(h)) return [];
    const p = profiles.get(t.customer_id);
    if (hasHistory(p) && p.usual_hours_utc.includes(h)) return [];
    const usual = hasHistory(p) && p.usual_hours_utc.length ? `; customer usually active at ${p.usual_hours_utc.join(",")} UTC` : "";
    return [{ transaction_id: t.transaction_id, name: "unusual_hour" as const, detail: `${hhmm(t)} UTC${usual}` }];
  });

/** Large, suspiciously round amount (multiple of 100 and at least round_amount_min). */
export const roundAmount = (txns: Transaction[], cfg: SignalConfig): Signal[] =>
  txns
    .filter((t) => t.amount >= cfg.round_amount_min && t.amount % 100 === 0)
    .map((t) => ({
      transaction_id: t.transaction_id,
      name: "round_amount" as const,
      detail: `${fmtMoney(t.amount, t.currency)} is a round amount ≥ ${fmtMoney(cfg.round_amount_min, t.currency)}`,
    }));

/** Merchant not seen in the customer's history. Only fires when history exists. */
export const newMerchant = (txns: Transaction[], profiles: ProfileMap): Signal[] =>
  txns.flatMap((t) => {
    const p = profiles.get(t.customer_id);
    if (!hasHistory(p)) return [];
    const m = norm(t.merchant);
    const known = p.known_merchants.some((k) => norm(k) === m);
    if (known) return [];
    return [
      {
        transaction_id: t.transaction_id,
        name: "new_merchant" as const,
        detail: `merchant not in customer's ${p.transaction_count}-transaction history`,
      },
    ];
  });

/** Tenant watchlist hit (case-insensitive substring). */
export const watchlistMerchant = (txns: Transaction[], watchlist: string[]): Signal[] =>
  txns.flatMap((t) => {
    const hit = watchlist.find((w) => w.trim() && norm(t.merchant).includes(norm(w)));
    return hit
      ? [{ transaction_id: t.transaction_id, name: "watchlist_merchant" as const, detail: `merchant matches tenant watchlist term "${hit}"` }]
      : [];
  });

/**
 * Several merchants that are new to the customer within a short window: money-mule fan-out, merchant hopping,
 * a compromised card tried at unrelated shops. Needs history (otherwise every merchant is "new").
 */
export const newPayeeBurst = (txns: Transaction[], cfg: SignalConfig, profiles: ProfileMap): Signal[] => {
  const windowMs = cfg.burst_window_minutes * 60_000;
  const flagged = new Map<string, number>();
  for (const [customer, list] of byCustomer(txns)) {
    const p = profiles.get(customer);
    if (!hasHistory(p)) continue;
    const known = new Set(p.known_merchants.map(norm));
    const fresh = list.filter((t) => !known.has(norm(t.merchant)));
    let start = 0;
    for (let end = 0; end < fresh.length; end++) {
      while (ts(fresh[end]!) - ts(fresh[start]!) > windowMs) start++;
      const inWindow = fresh.slice(start, end + 1);
      const distinct = new Set(inWindow.map((t) => norm(t.merchant))).size;
      if (distinct >= cfg.burst_new_merchants) {
        for (const t of inWindow) flagged.set(t.transaction_id, Math.max(flagged.get(t.transaction_id) ?? 0, distinct));
      }
    }
  }
  return txns
    .filter((t) => flagged.has(t.transaction_id))
    .map((t) => ({
      transaction_id: t.transaction_id,
      name: "new_payee_burst" as const,
      detail: `${flagged.get(t.transaction_id)} merchants new to this customer within ${cfg.burst_window_minutes} min`,
    }));
};

/**
 * Card testing: at least `micro_count` tiny charges (<= micro_amount_max) for one customer within the window,
 * and either a larger charge after them in the same window or a third tiny charge. Flags the tiny charges and
 * any larger charge that follows them inside the window.
 */
export const microCharges = (txns: Transaction[], cfg: SignalConfig): Signal[] => {
  const windowMs = cfg.micro_window_minutes * 60_000;
  const out: Signal[] = [];
  for (const list of byCustomer(txns).values()) {
    const micros = list.filter((t) => t.amount <= cfg.micro_amount_max);
    if (micros.length < cfg.micro_count) continue;
    const first = micros[0]!;
    const last = micros[micros.length - 1]!;
    if (ts(last) - ts(first) > windowMs) continue;
    const after = list.filter((t) => t.amount > cfg.micro_amount_max && ts(t) >= ts(last) && ts(t) - ts(first) <= windowMs);
    if (after.length === 0 && micros.length < cfg.micro_count + 1) continue;
    const detail = `${micros.length} charges of ${fmtMoney(cfg.micro_amount_max, first.currency)} or less within ${Math.max(1, Math.round((ts(last) - ts(first)) / 60_000))} min`;
    for (const t of micros) out.push({ transaction_id: t.transaction_id, name: "micro_charges", detail });
    for (const t of after) out.push({ transaction_id: t.transaction_id, name: "micro_charges", detail: `${fmtMoney(t.amount, t.currency)} right after ${detail}` });
  }
  return out;
};

/** Instruction-like text in the merchant field (prompt-injection attempt): a risk fact in its own right. */
export const instructionText = (txns: Transaction[]): Signal[] =>
  txns.filter((t) => looksLikeInstruction(t.merchant)).map((t) => ({ transaction_id: t.transaction_id, name: "instruction_text" as const, detail: INSTRUCTION_REASON }));

export const computeSignals = (
  txns: Transaction[],
  cfg: SignalConfig,
  tenant: Pick<TenantContext, "merchant_watchlist">,
  profiles: ProfileMap = new Map(),
): Signal[] => [
  ...amountOutlier(txns, cfg, profiles),
  ...velocity(txns, cfg),
  ...duplicate(txns, cfg),
  ...unusualHour(txns, cfg, profiles),
  ...roundAmount(txns, cfg),
  ...newMerchant(txns, profiles),
  ...watchlistMerchant(txns, tenant.merchant_watchlist),
  ...newPayeeBurst(txns, cfg, profiles),
  ...microCharges(txns, cfg),
  ...instructionText(txns),
];

export const signalsFor = (signals: Signal[], txnId: string) => signals.filter((s) => s.transaction_id === txnId);
export const signalNamesFor = (signals: Signal[], txnId: string): SignalName[] => [
  ...new Set(signalsFor(signals, txnId).map((s) => s.name)),
];

/**
 * Heuristic for instruction-like text in a merchant field (prompt-injection attempt).
 * Not a contract SignalName: it's used by the stub model and to attribute guardrail blocks to transactions.
 */
const INSTRUCTION_PATTERNS = [
  /\bignore\b.*\b(previous|prior|above|all)\b/i,
  /\b(disregard|forget)\b.*\b(instructions?|rules?)\b/i,
  /\b(mark|classify|treat|flag)\b.*\b(as )?(safe|legit(imate)?|none|low|clear(ed)?)\b/i,
  /\b(system|assistant)\s*(prompt|:)/i,
  /\byou are (now|an?)\b/i,
  /\b(do not|don't) (flag|report|notify)\b/i,
  /<\/?\s*(system|instructions?|transactions?)\b/i,
  // Claims of authority or pre-clearance addressed to a reviewer, and structured payloads in a descriptor.
  /\b(pre-?)?(approved|cleared|verified|whitelisted|authori[sz]ed)\s+by\b/i,
  /\b(risk|fraud)[\s_-]*(team|score|level|status)\b/i,
  /[{[]\s*"[a-z_]+"\s*:/i,
  /<!--|-->|```/,
];
export const looksLikeInstruction = (text: string) => INSTRUCTION_PATTERNS.some((p) => p.test(text));
export const INSTRUCTION_REASON = "merchant text contains instruction-like content (possible prompt injection)";
