/**
 * Shared data contracts for the Risk Monitor.
 * FROZEN after phase 0. Changes go through the lead and every package imports from here (never copies).
 */
import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */
export const MAX_BATCH = 25;
export const MAX_MERCHANT_LENGTH = 200;

/* ------------------------------------------------------------------ */
/* Input                                                               */
/* ------------------------------------------------------------------ */
// Strip ASCII control characters from free text before any processing.
const cleanText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .transform((s) => s.replace(/[\u0000-\u001F\u007F]/g, " "));

/** Ids are interpolated into prompts: a closed character set keeps them from carrying instructions. */
export const ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,64}$/;
const idString = () => z.string().regex(ID_PATTERN, "ids may contain only letters, digits and _ . : @ -");

export const TransactionSchema = z.object({
  transaction_id: idString(),
  customer_id: idString(),
  amount: z.number().positive().finite(),
  currency: z.string().length(3).toUpperCase().default("GBP"),
  merchant: cleanText(MAX_MERCHANT_LENGTH),
  timestamp: z.iso.datetime({ offset: true }),
});
export type Transaction = z.infer<typeof TransactionSchema>;

/** Public API body: POST /v1/analyze */
export const AnalyzeRequestSchema = z
  .object({
    transactions: z.array(TransactionSchema).min(1).max(MAX_BATCH),
  })
  .refine(
    (r) => new Set(r.transactions.map((t) => t.transaction_id)).size === r.transactions.length,
    { message: "transaction_id values must be unique within a batch", path: ["transactions"] },
  );
export type AnalyzeRequest = z.infer<typeof AnalyzeRequestSchema>;

/* ------------------------------------------------------------------ */
/* Tenancy                                                             */
/* ------------------------------------------------------------------ */
export const RiskLevelSchema = z.enum(["none", "low", "review", "high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;
export const RISK_ORDER: Record<RiskLevel, number> = { none: 0, low: 1, review: 2, high: 3 };

export const ChannelSchema = z.enum(["stable", "canary"]);
export const CHANNEL_OVERRIDE_HEADER = "x-risk-monitor-channel";
export type Channel = z.infer<typeof ChannelSchema>;

/** Stored in DynamoDB `tenants` (AWS) or config/tenants.local.json (local). No secrets here. */
export const TenantProfileSchema = z.object({
  tenant_id: z.string().regex(/^[a-z0-9-]{3,32}$/),
  display_name: z.string(),
  /** Cognito app client id(s) that authenticate as this tenant. */
  client_ids: z.array(z.string()).min(1),
  channel: ChannelSchema.default("stable"),
  /** Minimum risk level that triggers notify_risk_team. */
  notify_threshold: RiskLevelSchema.default("high"),
  /** Merchants (case-insensitive substring) the tenant wants treated as a signal. */
  merchant_watchlist: z.array(z.string()).default([]),
  /**
   * Internal / QA tenants only: may request a release ring per call with the
   * CHANNEL_OVERRIDE_HEADER (used by the eval gate to test canary before promotion).
   * Customer tenants keep this false, so their ring is decided by the server alone.
   */
  allow_channel_override: z.boolean().default(false),
});
export type TenantProfile = z.infer<typeof TenantProfileSchema>;

/** The subset of the tenant profile the agent needs (passed by the adapter, trusted). */
export const TenantContextSchema = TenantProfileSchema.pick({
  tenant_id: true,
  channel: true,
  notify_threshold: true,
  merchant_watchlist: true,
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

/* ------------------------------------------------------------------ */
/* Adapter -> Agent (AgentCore /invocations body)                      */
/* ------------------------------------------------------------------ */
/**
 * The agent trusts `tenant` because only the adapter's IAM role can invoke the runtime
 * (or, locally, only the gateway can reach the agent container).
 */
export const AgentInvocationSchema = z.object({
  run_id: z.string().min(8),
  tenant: TenantContextSchema,
  transactions: z.array(TransactionSchema).min(1).max(MAX_BATCH),
  /** Epoch ms by which the agent must return (stage-2 is cut off before this). */
  deadline_epoch_ms: z.number().int().positive(),
});
export type AgentInvocation = z.infer<typeof AgentInvocationSchema>;

/* ------------------------------------------------------------------ */
/* Signals (deterministic)                                             */
/* ------------------------------------------------------------------ */
export const SignalNameSchema = z.enum([
  "amount_outlier", // amount far above customer's median / history
  "velocity", // many transactions for a customer in a short window
  "duplicate", // same customer+merchant+amount within minutes
  "unusual_hour", // 00:00–05:00 UTC
  "round_amount", // large, suspiciously round amount
  "new_merchant", // merchant not seen in customer's history
  "watchlist_merchant", // tenant watchlist hit
  // Added in 1.1 (additive): patterns the LLM missed when left to wording alone.
  "new_payee_burst", // several merchants new to the customer within a short window (fan-out, merchant hopping)
  "micro_charges", // tiny "test" charges, then a larger one (card testing)
  "instruction_text", // instruction-like text in a merchant field (prompt injection attempt)
]);
export type SignalName = z.infer<typeof SignalNameSchema>;

export const SignalSchema = z.object({
  transaction_id: z.string(),
  name: SignalNameSchema,
  detail: z.string(), // human-readable evidence, e.g. "11.2x customer median (£445)"
});
export type Signal = z.infer<typeof SignalSchema>;

/* ------------------------------------------------------------------ */
/* Output                                                              */
/* ------------------------------------------------------------------ */
export const DecidedBySchema = z.enum(["screen", "review", "audit", "signals_only", "guardrail"]);
export const ReviewStatusSchema = z.enum(["not_required", "complete", "incomplete", "disabled"]);

export const FindingSchema = z.object({
  transaction_id: z.string(),
  customer_id: z.string(),
  risk_level: RiskLevelSchema,
  /** Which stage produced the final verdict. `guardrail` = blocked_input. */
  decided_by: DecidedBySchema,
  review_status: ReviewStatusSchema,
  reasons: z.array(z.string()),
  signals: z.array(SignalNameSchema),
  /** true when the guardrail intervened on this transaction's content. */
  blocked_input: z.boolean().default(false),
});
export type Finding = z.infer<typeof FindingSchema>;

export const AnalyzeResponseSchema = z.object({
  run_id: z.string(),
  tenant_id: z.string(),
  prompt_version: z.object({ screen: z.string(), review: z.string() }),
  models: z.object({ screen: z.string(), review: z.string().nullable() }),
  degraded: z.boolean(), // true if LLM unavailable and signals-only verdicts were returned
  summary: z.object({
    total: z.number().int(),
    flagged: z.number().int(), // risk_level >= review
    audited: z.number().int(),
    screener_misses: z.number().int(), // audit overturned a screen "clear"
    review_incomplete: z.number().int(),
    highest_risk: RiskLevelSchema,
    narrative: z.string(),
  }),
  findings: z.array(FindingSchema),
  notification: z.object({
    attempted: z.boolean(),
    event_published: z.boolean(),
    event_ids: z.array(z.string()),
    error: z.string().optional(),
  }),
  timings_ms: z.object({ total: z.number(), screen: z.number(), review: z.number() }),
});
export type AnalyzeResponse = z.infer<typeof AnalyzeResponseSchema>;

/* ------------------------------------------------------------------ */
/* Webhook / EventBridge event                                         */
/* ------------------------------------------------------------------ */
export const EVENT_SOURCE = "risk-monitor";
export const EVENT_DETAIL_TYPE = "RiskDetected";

/** EventBridge `detail` and the JSON body the tenant webhook receives. */
export const RiskDetectedEventSchema = z.object({
  event_id: z.string(), // = eventId(run_id, transaction_id); receivers dedupe on this
  tenant_id: z.string(),
  run_id: z.string(),
  prompt_version: z.object({ screen: z.string(), review: z.string() }),
  occurred_at: z.iso.datetime(),
  finding: FindingSchema,
  transaction: TransactionSchema,
});
export type RiskDetectedEvent = z.infer<typeof RiskDetectedEventSchema>;

/* ------------------------------------------------------------------ */
/* MCP tool: get_customer_history                                      */
/* ------------------------------------------------------------------ */
export const HISTORY_TOOL_NAME = "get_customer_history";

export const CustomerHistoryInputSchema = z.object({
  tenant_id: z.string(),
  customer_ids: z.array(z.string()).min(1).max(MAX_BATCH),
  lookback_days: z.number().int().min(1).max(365).default(90),
  /** The current batch's ids: a batch must never count as its own history. */
  exclude_transaction_ids: z.array(z.string()).max(1000).optional(),
});
export type CustomerHistoryInput = z.infer<typeof CustomerHistoryInputSchema>;

export const CustomerProfileSchema = z.object({
  customer_id: z.string(),
  transaction_count: z.number().int(),
  median_amount: z.number().nullable(),
  p95_amount: z.number().nullable(),
  known_merchants: z.array(z.string()),
  usual_hours_utc: z.array(z.number().int().min(0).max(23)),
  first_seen: z.string().nullable(),
});
export const CustomerHistoryOutputSchema = z.object({
  customers: z.array(CustomerProfileSchema),
});
export type CustomerProfile = z.infer<typeof CustomerProfileSchema>;
export type CustomerHistoryOutput = z.infer<typeof CustomerHistoryOutputSchema>;

/* ------------------------------------------------------------------ */
/* Config files                                                        */
/* ------------------------------------------------------------------ */
/** config/defaults.json, baked into the image. */
/** Per-stage model settings. temperature: sampling temperature; 0 keeps verdicts as repeatable as Bedrock allows. */
const ModelConfigSchema = z.object({
  model_id: z.string(),
  effort: z.enum(["low", "medium", "high"]).optional(),
  temperature: z.number().min(0).max(1).optional(),
});

export const AppConfigSchema = z.object({
  prompts: z.object({ screen: z.string(), review: z.string() }), // versions, e.g. "1.0.0"
  models: z.object({
    screen: ModelConfigSchema,
    review: ModelConfigSchema,
  }),
  review: z.object({
    enabled: z.boolean(),
    audit_clears_per_run: z.number().int().min(0).max(5),
  }),
  limits: z.object({
    max_batch: z.number().int().max(MAX_BATCH),
    /** Adapter sets deadline = now + this. Keep below the front-door timeout. */
    request_budget_ms: z.number().int().positive(),
    /** Reserve kept for policy gate + persistence + publish after stage 2 is cut. */
    finalize_reserve_ms: z.number().int().positive(),
  }),
  signals: z.object({
    amount_outlier_multiple: z.number().positive(),
    velocity_window_minutes: z.number().int().positive(),
    velocity_count: z.number().int().positive(),
    duplicate_window_minutes: z.number().int().positive(),
    unusual_hours_utc: z.array(z.number().int().min(0).max(23)),
    round_amount_min: z.number().positive(),
    // Added in 1.1; defaults keep older config files valid.
    burst_window_minutes: z.number().int().positive().default(60),
    burst_new_merchants: z.number().int().min(2).default(3),
    micro_amount_max: z.number().positive().default(5),
    micro_count: z.number().int().min(2).default(2),
    micro_window_minutes: z.number().int().positive().default(60),
  }),
  /** Signals that hold a verdict at or above a level whatever the models say (policy, not prompt). */
  risk_floors: z.partialRecord(SignalNameSchema, RiskLevelSchema).default({}),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

/** config/release.json: source of truth for which runtime version each endpoint serves. */
export const ReleaseConfigSchema = z.object({
  stable: z.string(), // AgentCore runtime version, e.g. "3"
  canary: z.string(),
  notes: z.string().optional(),
});
export type ReleaseConfig = z.infer<typeof ReleaseConfigSchema>;

/* ------------------------------------------------------------------ */
/* Errors (all HTTP error bodies)                                      */
/* ------------------------------------------------------------------ */
export const ErrorCodeSchema = z.enum([
  "unauthorized",
  "forbidden",
  "not_found",
  "validation_error",
  "batch_too_large",
  "payload_too_large",
  "rate_limited",
  "agent_error",
  "timeout",
  "internal",
]);
export const ErrorBodySchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    request_id: z.string().optional(),
    details: z.unknown().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;
