import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { EVENT_DETAIL_TYPE, EVENT_SOURCE, type RiskDetectedEvent } from "@risk-monitor/contracts";

export interface PublishResult {
  event_id: string;
  ok: boolean;
  error?: string;
}

/** Delivery seam for RiskDetected events. Implementations never throw: failures are returned per event. */
export interface EventPublisher {
  readonly mode: "eventbridge" | "local" | "disabled";
  publish(events: RiskDetectedEvent[]): Promise<PublishResult[]>;
}

export class EventBridgePublisher implements EventPublisher {
  readonly mode = "eventbridge" as const;
  constructor(
    private readonly busName: string,
    private readonly client: EventBridgeClient = new EventBridgeClient({}),
  ) {}

  async publish(events: RiskDetectedEvent[]): Promise<PublishResult[]> {
    const results: PublishResult[] = [];
    // PutEvents accepts at most 10 entries per call.
    for (let i = 0; i < events.length; i += 10) {
      const chunk = events.slice(i, i + 10);
      try {
        const res = await this.client.send(
          new PutEventsCommand({
            Entries: chunk.map((e) => ({
              Source: EVENT_SOURCE,
              DetailType: EVENT_DETAIL_TYPE,
              EventBusName: this.busName,
              Detail: JSON.stringify(e),
            })),
          }),
        );
        // Entries are positional; a failed entry carries ErrorCode/ErrorMessage (FailedEntryCount > 0).
        chunk.forEach((e, idx) => {
          const entry = res.Entries?.[idx];
          if (!entry || entry.ErrorCode || !entry.EventId) {
            results.push({ event_id: e.event_id, ok: false, error: `${entry?.ErrorCode ?? "NoEntry"}: ${entry?.ErrorMessage ?? "no EventId returned"}` });
          } else {
            results.push({ event_id: e.event_id, ok: true });
          }
        });
      } catch (err) {
        for (const e of chunk) results.push({ event_id: e.event_id, ok: false, error: (err as Error).name || "PutEventsError" });
      }
    }
    return results;
  }
}

/** Local mode: POST straight to the mock webhook (compose), with the same idempotency key a real receiver dedupes on. */
export class LocalWebhookPublisher implements EventPublisher {
  readonly mode = "local" as const;
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 3000,
  ) {}

  async publish(events: RiskDetectedEvent[]): Promise<PublishResult[]> {
    return Promise.all(
      events.map(async (e) => {
        try {
          const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, "")}/${encodeURIComponent(e.tenant_id)}`, {
            method: "POST",
            headers: { "content-type": "application/json", "Idempotency-Key": e.event_id, "x-api-key": "local-dev-key" },
            body: JSON.stringify(e),
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          return res.ok ? { event_id: e.event_id, ok: true } : { event_id: e.event_id, ok: false, error: `HTTP ${res.status}` };
        } catch (err) {
          return { event_id: e.event_id, ok: false, error: (err as Error).message };
        }
      }),
    );
  }
}

export class DisabledPublisher implements EventPublisher {
  readonly mode = "disabled" as const;
  async publish(): Promise<PublishResult[]> {
    return [];
  }
}
