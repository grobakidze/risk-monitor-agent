/**
 * notify_risk_team: the LLM may *request* notifications; code decides what is actually published.
 *
 * - Tool-time guard: ids must be in the batch, evidence must be non-empty. The tool takes no tenant,
 *   destination, URL or secret: those come from the trusted invocation context.
 * - Commit-time guard (after the policy gate): only ids whose FINAL verdict >= tenant.notify_threshold are published.
 * - Safety net: final verdicts >= threshold that the LLM did not request are published by code (`notify_safety_net`).
 * - Dedupe by event_id = eventId(run_id, transaction_id).
 */
import { z } from "zod";
import { tool } from "@strands-agents/sdk";
import {
  RISK_ORDER,
  eventId,
  hashCustomerId,
  type AnalyzeResponse,
  type RiskDetectedEvent,
  type TenantContext,
  type Transaction,
} from "@risk-monitor/contracts";
import type { Logger } from "../telemetry.js";
import type { Verdict } from "../types.js";
import type { EventPublisher } from "./publisher.js";

export const NOTIFY_TOOL_NAME = "notify_risk_team";

export const NotifyInputSchema = z.object({
  notifications: z
    .array(
      z.object({
        transaction_id: z.string().describe("A transaction id from this batch"),
        evidence: z.string().describe("Concrete evidence for alerting the risk team"),
      }),
    )
    .min(1)
    .max(25),
});
export type NotifyInput = z.infer<typeof NotifyInputSchema>;

export interface NotifyEntryResult {
  transaction_id: string;
  status: "queued" | "duplicate" | "rejected";
  reason?: string;
}

export interface CommitResult {
  notification: AnalyzeResponse["notification"];
  failed: number;
  safetyNet: string[];
  rejectedBelowThreshold: string[];
}

export interface NotifierOptions {
  runId: string;
  tenant: TenantContext;
  promptVersion: { screen: string; review: string };
  batch: Transaction[];
  publisher: EventPublisher;
  log: Logger;
  now?: () => Date;
}

export class Notifier {
  private readonly batch: Map<string, Transaction>;
  private readonly requests = new Map<string, { evidence: string; stage: string }>();
  private readonly published = new Set<string>();

  constructor(private readonly o: NotifierOptions) {
    this.batch = new Map(o.batch.map((t) => [t.transaction_id, t]));
  }

  /** Tool-time guard. Never throws; returns a per-entry status the LLM can read. */
  request(input: NotifyInput, stage: string): NotifyEntryResult[] {
    return input.notifications.map(({ transaction_id, evidence }) => {
      const reject = (reason: string): NotifyEntryResult => {
        this.o.log.warn("notify_rejected", { transaction_id, reason, stage });
        return { transaction_id, status: "rejected", reason };
      };
      if (!this.batch.has(transaction_id)) return reject("transaction_id is not in this batch");
      if (!evidence?.trim()) return reject("evidence is required");
      if (this.requests.has(transaction_id)) return { transaction_id, status: "duplicate" };
      this.requests.set(transaction_id, { evidence: evidence.trim(), stage });
      return { transaction_id, status: "queued" };
    });
  }

  get requestedIds() {
    return [...this.requests.keys()];
  }

  private toEvent(v: Verdict): RiskDetectedEvent {
    const t = this.batch.get(v.transaction_id)!;
    return {
      event_id: eventId(this.o.runId, v.transaction_id),
      tenant_id: this.o.tenant.tenant_id,
      run_id: this.o.runId,
      prompt_version: this.o.promptVersion,
      occurred_at: (this.o.now?.() ?? new Date()).toISOString(),
      finding: {
        transaction_id: v.transaction_id,
        customer_id: t.customer_id,
        risk_level: v.risk_level,
        decided_by: v.decided_by,
        review_status: v.review_status,
        reasons: v.reasons,
        signals: v.signals,
        blocked_input: v.blocked_input,
      },
      transaction: t,
    };
  }

  /** Publishes after the policy gate. Never throws. */
  async commit(finalVerdicts: Verdict[]): Promise<CommitResult> {
    const threshold = RISK_ORDER[this.o.tenant.notify_threshold];
    const meets = (v: Verdict) => RISK_ORDER[v.risk_level] >= threshold;
    const rejectedBelowThreshold: string[] = [];
    const safetyNet: string[] = [];
    const toSend: RiskDetectedEvent[] = [];

    for (const v of finalVerdicts) {
      const requested = this.requests.has(v.transaction_id);
      if (!meets(v)) {
        if (requested) {
          rejectedBelowThreshold.push(v.transaction_id);
          this.o.log.info("notify_rejected_below_threshold", {
            transaction_id: v.transaction_id,
            risk_level: v.risk_level,
            threshold: this.o.tenant.notify_threshold,
          });
        }
        continue;
      }
      const ev = this.toEvent(v);
      if (this.published.has(ev.event_id) || toSend.some((e) => e.event_id === ev.event_id)) continue;
      if (!requested) {
        safetyNet.push(v.transaction_id);
        const t = this.batch.get(v.transaction_id)!;
        this.o.log.warn("notify_safety_net", {
          transaction_id: v.transaction_id,
          customer: hashCustomerId(this.o.tenant.tenant_id, t.customer_id),
          risk_level: v.risk_level,
          decided_by: v.decided_by,
          review_status: v.review_status,
        });
      }
      toSend.push(ev);
    }

    if (this.o.publisher.mode === "disabled" || toSend.length === 0) {
      if (toSend.length) this.o.log.info("notify_disabled", { would_publish: toSend.length });
      return {
        notification: { attempted: false, event_published: false, event_ids: [] },
        failed: 0,
        safetyNet,
        rejectedBelowThreshold,
      };
    }

    const results = await this.o.publisher.publish(toSend);
    const ok = results.filter((r) => r.ok).map((r) => r.event_id);
    ok.forEach((id) => this.published.add(id));
    const failed = results.filter((r) => !r.ok);
    for (const f of failed) this.o.log.error("event_publish_failed", { event_id: f.event_id, error: f.error });
    return {
      notification: {
        attempted: true,
        event_published: ok.length > 0 && failed.length === 0,
        event_ids: ok,
        ...(failed.length ? { error: `${failed.length} of ${toSend.length} events failed to publish` } : {}),
      },
      failed: failed.length,
      safetyNet,
      rejectedBelowThreshold,
    };
  }
}

/** Strands tool bound to one request's Notifier. The schema has no tenant/destination fields. */
export const createNotifyTool = (notifier: Notifier, stage: "screen" | "review") =>
  tool({
    name: NOTIFY_TOOL_NAME,
    description:
      "Ask for the risk team to be alerted about transactions in this batch. Give transaction ids and the concrete evidence. " +
      "Alerts are only delivered if the final verdict meets the tenant's notification threshold. You cannot choose recipients.",
    inputSchema: NotifyInputSchema,
    callback: (input) => {
      const results = notifier.request(input, stage);
      return { results, note: "queued entries are delivered after the final policy check" };
    },
  });
