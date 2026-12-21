/**
 * Structured JSON logs + CloudWatch EMF metrics written to stdout.
 * Never log raw customer ids: use `hashCustomerId` from contracts.
 */
type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Sink = (line: string) => void;
let sink: Sink = (line) => process.stdout.write(line + "\n");
let minLevel: Level = "info";

export const setLogSink = (s: Sink) => {
  sink = s;
};
export const setLogLevel = (l: string) => {
  if (l in ORDER) minLevel = l as Level;
};

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export const createLogger = (base: Record<string, unknown> = {}): Logger => {
  const emit = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < ORDER[minLevel]) return;
    sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...base, ...fields }));
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (f) => createLogger({ ...base, ...f }),
  };
};

export const logger = createLogger({ service: "risk-monitor-agent" });

export const METRIC_NAMES = [
  "Flagged",
  "ScreenerMiss",
  "ReviewIncomplete",
  "EventPublishFailed",
  "GuardrailBlocked",
  "Degraded",
  "LatencyMs",
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

/** Emits one CloudWatch Embedded Metric Format record. */
export const emitMetrics = (
  dims: { TenantId: string; PromptVersion: string },
  values: Partial<Record<MetricName, number>>,
  extra: Record<string, unknown> = {},
) => {
  const names = METRIC_NAMES.filter((n) => values[n] !== undefined);
  sink(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: "RiskMonitor",
            Dimensions: [["TenantId", "PromptVersion"]],
            Metrics: names.map((Name) => ({ Name, Unit: Name === "LatencyMs" ? "Milliseconds" : "Count" })),
          },
        ],
      },
      ...dims,
      ...values,
      ...extra,
    }),
  );
};

/**
 * Enables Strands OpenTelemetry tracing only when OTEL env vars are present.
 * Dynamic import keeps the OTel deps optional. On AgentCore, trace delivery also needs CloudWatch Transaction Search (opt-in: -c tracing=true).
 */
export const maybeEnableTracing = async (env: Record<string, string | undefined> = process.env) => {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT && !env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return false;
  try {
    const mod = (await import("@strands-agents/sdk/telemetry")) as { setupTracer?: (o?: unknown) => unknown };
    mod.setupTracer?.({ exporters: { otlp: true } });
    logger.info("otel_enabled");
    return true;
  } catch (e) {
    logger.warn("otel_setup_failed", { error: (e as Error).message });
    return false;
  }
};
