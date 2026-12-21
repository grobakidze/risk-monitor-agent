/**
 * Browser side of the console.
 *   local mode:  talks only to the local /api proxy (see server/proxy.ts), which holds the credentials
 *   hosted mode: calls POST /v1/analyze directly with the signed-in user's access token (see hosted.ts)
 */
import {
  AnalyzeResponseSchema,
  CHANNEL_OVERRIDE_HEADER,
  RiskDetectedEventSchema,
  type AnalyzeResponse,
  type RiskDetectedEvent,
} from "@risk-monitor/contracts/schemas";
import { z } from "zod";

export type TargetId = "local" | "aws";
export type ChannelChoice = "" | "stable" | "canary";

export interface TargetInfo {
  id: TargetId;
  label: string;
  available: boolean;
  detail: string;
  tenants: string[];
}

export interface Upstream {
  status: number;
  latency_ms: number;
  body: unknown;
  request_id?: string | null;
}

export type AnalyzeOutcome =
  | { ok: true; status: number; latency_ms: number; response: AnalyzeResponse }
  | { ok: false; status: number; latency_ms: number; error: string; details?: unknown };

const proxyJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(path, init);
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `console proxy returned ${res.status}`);
  return body as T;
};

export const getTargets = () => proxyJson<{ targets: TargetInfo[] }>("/api/targets").then((r) => r.targets);

const qs = (p: Record<string, string>) => new URLSearchParams(Object.entries(p).filter(([, v]) => v)).toString();

const describeError = (u: Upstream): { error: string; details?: unknown } => {
  const b = u.body as { error?: { code?: string; message?: string; details?: unknown } | string; message?: string } | string;
  if (typeof b === "string") return { error: b.slice(0, 500) || `HTTP ${u.status}` };
  if (b && typeof b.error === "object") return { error: `${b.error.code ?? "error"}: ${b.error.message ?? ""}`, details: b.error.details };
  if (b && typeof b.error === "string") return { error: b.error };
  if (b && typeof b.message === "string") return { error: b.message };
  return { error: `HTTP ${u.status}` };
};

export const analyze = async (target: TargetId, tenant: string, channel: ChannelChoice, body: unknown): Promise<AnalyzeOutcome> => {
  const u = await proxyJson<Upstream>(`/api/analyze?${qs({ target, tenant, channel })}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return toOutcome(u);
};

/** Hosted mode: straight to the API. The tenant is NOT sent: the API takes it from the token. */
export const analyzeDirect = async (apiUrl: string, accessToken: string, channel: ChannelChoice, body: unknown): Promise<AnalyzeOutcome> => {
  const started = performance.now();
  const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${accessToken}` };
  if (channel) headers[CHANNEL_OVERRIDE_HEADER] = channel;
  const res = await fetch(apiUrl, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return toOutcome({ status: res.status, latency_ms: Math.round(performance.now() - started), body: parsed, request_id: res.headers.get("x-request-id") });
};

const toOutcome = (u: Upstream): AnalyzeOutcome => {
  if (u.status !== 200) return { ok: false, status: u.status, latency_ms: u.latency_ms, ...describeError(u) };
  const parsed = AnalyzeResponseSchema.safeParse(u.body);
  if (!parsed.success) return { ok: false, status: u.status, latency_ms: u.latency_ms, error: "response did not match AnalyzeResponseSchema", details: z.treeifyError(parsed.error) };
  return { ok: true, status: u.status, latency_ms: u.latency_ms, response: parsed.data };
};

export interface ReceivedEvent {
  event_id: string;
  received_at: string;
  api_key_present: boolean;
  tenant_matches: boolean;
  event: RiskDetectedEvent;
}

const ReceivedSchema = z.object({
  events: z.array(
    z.object({
      event_id: z.string(),
      received_at: z.string(),
      api_key_present: z.boolean().default(false),
      tenant_matches: z.boolean().default(true),
      event: RiskDetectedEventSchema,
    }),
  ),
});

export const getReceived = async (target: TargetId, tenant: string): Promise<ReceivedEvent[]> => {
  const u = await proxyJson<Upstream>(`/api/received?${qs({ target, tenant })}`);
  if (u.status !== 200) throw new Error(`webhook receiver: ${describeError(u).error}`);
  const parsed = ReceivedSchema.safeParse(u.body);
  if (!parsed.success) throw new Error("webhook receiver returned an unexpected shape");
  return parsed.data.events.slice().reverse(); // newest first
};
