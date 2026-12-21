import { timingSafeEqual } from "node:crypto";
import { RiskDetectedEventSchema } from "@risk-monitor/contracts";
import type { ReceiverStore } from "./store.js";

export interface WebhookRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>;
  body: string;
}
export interface WebhookResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const TENANT_RE = /^[a-z0-9-]{3,32}$/;
const json = (statusCode: number, body: unknown): WebhookResponse => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const header = (h: Record<string, string | undefined>, name: string) => {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === lower) return v;
  return undefined;
};

/**
 * Accepts the bare RiskDetected detail (expected: API Destination with InputPath `$.detail`)
 * and, defensively, a full EventBridge envelope ({ "detail-type", detail }).
 */
const unwrap = (body: unknown): unknown => {
  if (body && typeof body === "object" && "detail" in body && "detail-type" in body) {
    return (body as { detail: unknown }).detail;
  }
  return body;
};

/** Resolves a tenant's expected x-api-key. When provided, every tenant route requires it. */
export type KeyResolver = (tenantId: string) => Promise<string | undefined>;

const sameKey = (provided: string | undefined, expected: string | undefined) => {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export const handleWebhookRequest = async (
  req: WebhookRequest,
  store: ReceiverStore,
  log: (line: string) => void = console.log,
  now: () => Date = () => new Date(),
  keyFor?: KeyResolver,
): Promise<WebhookResponse> => {
  const segments = req.path.split("/").filter(Boolean);
  // Deployed receiver: the tenant's key (the same secret its EventBridge Connection sends) is required
  // to deliver to, or read from, that tenant's inbox. Unknown tenant and wrong key look identical.
  const authorized = async (tenantId: string) =>
    !keyFor || sameKey(header(req.headers, "x-api-key"), await keyFor(tenantId));

  if (req.method === "GET" && req.path === "/healthz") return json(200, { status: "ok" });

  // POST /webhook/{tenant_id}
  if (segments[0] === "webhook" && segments.length === 2) {
    if (req.method !== "POST") return json(405, { error: "method not allowed" });
    const tenantId = segments[1]!;
    if (!TENANT_RE.test(tenantId)) return json(400, { error: "invalid tenant_id in path" });
    if (!(await authorized(tenantId))) return json(401, { error: "unauthorized" });

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(req.body);
    } catch {
      return json(400, { error: "body is not valid JSON" });
    }
    const parsed = RiskDetectedEventSchema.safeParse(unwrap(parsedJson));
    if (!parsed.success) {
      return json(400, {
        error: "body is not a RiskDetected event",
        details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    const event = parsed.data;
    const apiKeyPresent = Boolean(header(req.headers, "x-api-key"));
    const idempotencyKey = header(req.headers, "idempotency-key") ?? null;
    const inserted = await store.put({
      tenant_id: tenantId,
      event_id: event.event_id,
      received_at: now().toISOString(),
      api_key_present: apiKeyPresent,
      idempotency_key: idempotencyKey,
      tenant_matches: event.tenant_id === tenantId,
      event,
    });
    log(
      `[mock-webhook] ${inserted ? "received" : "duplicate"} tenant=${tenantId} event=${event.event_id} ` +
        `run=${event.run_id} txn=${event.finding.transaction_id} risk=${event.finding.risk_level} ` +
        `api_key=${apiKeyPresent ? "yes" : "no"}${event.tenant_id === tenantId ? "" : ` TENANT_MISMATCH(event=${event.tenant_id})`}`,
    );
    // 2xx for duplicates too, so at-least-once senders stop retrying.
    return json(200, { status: inserted ? "received" : "duplicate", event_id: event.event_id });
  }

  if (req.path === "/received") {
    if (req.method === "GET") {
      const tenantId = req.query.get("tenant_id");
      if (!tenantId || !TENANT_RE.test(tenantId)) return json(400, { error: "tenant_id query parameter is required" });
      if (!(await authorized(tenantId))) return json(401, { error: "unauthorized" });
      const events = await store.list(tenantId);
      events.sort((a, b) => a.received_at.localeCompare(b.received_at));
      return json(200, { tenant_id: tenantId, count: events.length, events });
    }
    if (req.method === "DELETE") {
      if (keyFor) return json(405, { error: "reset is disabled on the deployed receiver" });
      if (!store.reset) return json(405, { error: "reset is not supported by this store" });
      await store.reset();
      return json(200, { status: "reset" });
    }
    return json(405, { error: "method not allowed" });
  }

  return json(404, { error: "not found" });
};
