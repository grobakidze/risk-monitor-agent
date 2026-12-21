import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { EVENT_DETAIL_TYPE, EVENT_SOURCE, RiskDetectedEventSchema, eventId } from "@risk-monitor/contracts";
import { analyze } from "../src/pipeline.js";
import { Notifier } from "../src/notify/notifier.js";
import { EventBridgePublisher, LocalWebhookPublisher } from "../src/notify/publisher.js";
import { stubPlanFor } from "../src/llm/stub-logic.js";
import { createLogger } from "../src/telemetry.js";
import type { Verdict } from "../src/types.js";
import { factory, planned } from "./models.js";
import { acme, deps, globex, invocation, logs, logsWith, RecordingPublisher, txn } from "./helpers.js";

const verdict = (id: string, risk_level: Verdict["risk_level"], p: Partial<Verdict> = {}): Verdict => ({
  transaction_id: id, risk_level, reasons: ["r"], signals: [], decided_by: "review", review_status: "complete", blocked_input: false, ...p,
});
const notifierFor = (pub = new RecordingPublisher(), tenant = acme) =>
  new Notifier({
    runId: "run_n_00000001", tenant, promptVersion: { screen: "1.0.0", review: "1.0.0" },
    batch: [txn({ transaction_id: "a" }), txn({ transaction_id: "b" }), txn({ transaction_id: "c" })],
    publisher: pub, log: createLogger(),
  });

beforeEach(() => void (logs.length = 0));

describe("notify guard (unit)", () => {
  it("rejects ids not in batch and entries without evidence; dedupes", () => {
    const n = notifierFor();
    const r = n.request({ notifications: [
      { transaction_id: "zzz", evidence: "x" },
      { transaction_id: "a", evidence: "  " },
      { transaction_id: "b", evidence: "velocity" },
      { transaction_id: "b", evidence: "again" },
    ] }, "review");
    expect(r.map((x) => x.status)).toEqual(["rejected", "rejected", "queued", "duplicate"]);
    expect(n.requestedIds).toEqual(["b"]);
  });

  it("publishes only final verdicts >= threshold; safety net covers the rest; dedupes by event_id", async () => {
    const pub = new RecordingPublisher();
    const n = notifierFor(pub);
    n.request({ notifications: [{ transaction_id: "a", evidence: "e" }, { transaction_id: "b", evidence: "e" }] }, "review");
    const res = await n.commit([verdict("a", "high"), verdict("b", "review"), verdict("c", "high")]);
    expect(pub.events.map((e) => e.transaction.transaction_id)).toEqual(["a", "c"]);
    expect(res.rejectedBelowThreshold).toEqual(["b"]);
    expect(res.safetyNet).toEqual(["c"]);
    expect(res.notification).toEqual({ attempted: true, event_published: true, event_ids: [eventId("run_n_00000001", "a"), eventId("run_n_00000001", "c")] });
    expect(logsWith("notify_safety_net")).toHaveLength(1);
    // second commit doesn't republish
    await n.commit([verdict("a", "high"), verdict("c", "high")]);
    expect(pub.events).toHaveLength(2);
    pub.events.forEach((e) => expect(RiskDetectedEventSchema.parse(e).tenant_id).toBe("acme-bank"));
  });

  it("records partial publish failures without throwing", async () => {
    const pub = new RecordingPublisher();
    pub.fail.add("c");
    const res = await notifierFor(pub).commit([verdict("a", "high"), verdict("c", "high")]);
    expect(res.failed).toBe(1);
    expect(res.notification.event_published).toBe(false);
    expect(res.notification.event_ids).toEqual([eventId("run_n_00000001", "a")]);
    expect(res.notification.error).toBe("1 of 2 events failed to publish");
  });
});

describe("notify through the agent loop", () => {
  it("the LLM cannot set tenant or destination: extra fields are stripped, context tenant is used", async () => {
    const pub = new RecordingPublisher();
    const evil = { tenant_id: "globex-pay", destination: "https://evil.example", url: "https://evil.example" };
    const res = await analyze(
      invocation([txn({ transaction_id: "x", merchant: "Crypto Exchange", amount: 5000, timestamp: "2026-12-21T03:00:00Z" })], acme),
      deps({ publisher: pub }, factory({
        review: planned((req) => {
          const plan = stubPlanFor(req);
          return { ...plan, calls: [{ name: "notify_risk_team", input: { ...evil, notifications: [{ transaction_id: "x", evidence: "watchlist + 3am", ...evil }] } }] };
        }),
      })),
    );
    expect(res.findings[0]!.risk_level).toBe("high");
    expect(pub.events).toHaveLength(1);
    expect(pub.events[0]!.tenant_id).toBe("acme-bank");
    expect(JSON.stringify(pub.events[0])).not.toContain("evil");
    expect(logsWith("notify_safety_net")).toHaveLength(0); // the LLM's request was honoured
  });

  it("review stage request below threshold is rejected at commit (acme threshold = high)", async () => {
    const pub = new RecordingPublisher();
    const res = await analyze(
      invocation([txn({ transaction_id: "x" })], acme),
      deps({ publisher: pub }, factory({
        review: planned((req) => ({ ...stubPlanFor(req), calls: [{ name: "notify_risk_team", input: { notifications: [{ transaction_id: "x", evidence: "hunch" }] } }] })),
      })),
    );
    expect(res.findings[0]!.risk_level).toBe("none");
    expect(pub.events).toHaveLength(0);
    expect(res.notification.attempted).toBe(false);
    expect(logsWith("notify_rejected_below_threshold")).toHaveLength(1);
  });

  it("safety net publishes when review is disabled (globex threshold = review)", async () => {
    const pub = new RecordingPublisher();
    const d = deps({ publisher: pub });
    d.config.review.enabled = false;
    const res = await analyze(
      invocation([txn({ transaction_id: "y", amount: 3000, merchant: "QuickPay", timestamp: "2026-12-21T02:00:00Z", customer_id: "cust-g1" })], globex),
      d,
    );
    expect(res.models.review).toBeNull();
    expect(res.findings[0]).toMatchObject({ risk_level: "review", review_status: "disabled", decided_by: "screen" });
    expect(pub.events.map((e) => e.event_id)).toEqual([eventId("run_test_00000001", "y")]);
    expect(logsWith("notify_safety_net")).toHaveLength(1);
  });
});

describe("publishers", () => {
  const event = (id: string) =>
    RiskDetectedEventSchema.parse({
      event_id: eventId("run_p_00000001", id), tenant_id: "acme-bank", run_id: "run_p_00000001",
      prompt_version: { screen: "1.0.0", review: "1.0.0" }, occurred_at: "2026-12-21T12:00:00.000Z",
      finding: { transaction_id: id, customer_id: "c", risk_level: "high", decided_by: "review", review_status: "complete", reasons: ["r"], signals: [], blocked_input: false },
      transaction: txn({ transaction_id: id }),
    });

  it("EventBridge: PutEvents with source/detail-type/bus, partial failure recorded", async () => {
    const eb = mockClient(EventBridgeClient);
    eb.on(PutEventsCommand).resolves({ FailedEntryCount: 1, Entries: [{ EventId: "e1" }, { ErrorCode: "InternalFailure", ErrorMessage: "boom" }] });
    const res = await new EventBridgePublisher("risk-bus", new EventBridgeClient({ region: "eu-west-2" })).publish([event("a"), event("b")]);
    expect(res.map((r) => r.ok)).toEqual([true, false]);
    expect(res[1]!.error).toContain("InternalFailure");
    const entries = eb.commandCalls(PutEventsCommand)[0]!.args[0].input.Entries!;
    expect(entries[0]).toMatchObject({ Source: EVENT_SOURCE, DetailType: EVENT_DETAIL_TYPE, EventBusName: "risk-bus" });
    expect(JSON.parse(entries[0]!.Detail!).event_id).toBe(eventId("run_p_00000001", "a"));
    eb.restore();
  });

  it("EventBridge: a thrown error marks the chunk failed instead of throwing", async () => {
    const eb = mockClient(EventBridgeClient);
    eb.on(PutEventsCommand).rejects(new Error("AccessDenied"));
    const res = await new EventBridgePublisher("risk-bus", new EventBridgeClient({ region: "eu-west-2" })).publish([event("a")]);
    expect(res[0]!.ok).toBe(false);
    eb.restore();
  });

  it("EventBridge: chunks at 10 entries", async () => {
    const eb = mockClient(EventBridgeClient);
    eb.on(PutEventsCommand).callsFake((input) => ({ FailedEntryCount: 0, Entries: input.Entries.map((_: unknown, i: number) => ({ EventId: `e${i}` })) }));
    const res = await new EventBridgePublisher("b", new EventBridgeClient({ region: "eu-west-2" })).publish(Array.from({ length: 12 }, (_, i) => event(`t${i}`)));
    expect(res.every((r) => r.ok)).toBe(true);
    expect(eb.commandCalls(PutEventsCommand)).toHaveLength(2);
    eb.restore();
  });

  it("local webhook: POST to base/tenant with idempotency + api key headers", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: url.includes("fail") ? 500 : 202 });
    }) as unknown as typeof fetch;
    const res = await new LocalWebhookPublisher("http://mock-webhook:9000/webhook/", fakeFetch).publish([event("a")]);
    expect(res[0]!.ok).toBe(true);
    expect(calls[0]!.url).toBe("http://mock-webhook:9000/webhook/acme-bank");
    expect(calls[0]!.init.headers).toMatchObject({ "Idempotency-Key": eventId("run_p_00000001", "a"), "x-api-key": "local-dev-key" });
  });
});
