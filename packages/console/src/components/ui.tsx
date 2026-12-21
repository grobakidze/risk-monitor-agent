import type { ReactNode } from "react";
import type { RiskLevel } from "@risk-monitor/contracts/schemas";

export const RiskBadge = ({ level }: { level: RiskLevel }) => (
  <span className={`badge risk-${level}`} data-testid="risk-badge">
    {level}
  </span>
);

export const Chip = ({ children, tone = "neutral", title }: { children: ReactNode; tone?: "neutral" | "info" | "warn" | "ok" | "bad"; title?: string }) => (
  <span className={`chip chip-${tone}`} title={title}>
    {children}
  </span>
);

export const Stat = ({ label, value, tone }: { label: string; value: ReactNode; tone?: string }) => (
  <div className={`stat ${tone ?? ""}`}>
    <div className="stat-value">{value}</div>
    <div className="stat-label">{label}</div>
  </div>
);

export const Panel = ({ title, actions, children, className }: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) => (
  <section className={`panel ${className ?? ""}`}>
    <header className="panel-head">
      <h2>{title}</h2>
      {actions && <div className="panel-actions">{actions}</div>}
    </header>
    <div className="panel-body">{children}</div>
  </section>
);

export const money = (amount: number, currency: string) => {
  try {
    return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
};

export const time = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-GB", { dateStyle: "short", timeStyle: "medium", timeZone: "UTC" }) + " UTC";
};

export const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
