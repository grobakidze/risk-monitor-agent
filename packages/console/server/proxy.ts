/**
 * Console back end, mounted into the Vite dev/preview server.
 *
 * The browser never sees a credential: Cognito client secrets, bearer tokens and the mock
 * receiver's per-tenant keys are fetched and used here, with the operator's own AWS credentials
 * (default provider chain). The browser only talks to /api/* on localhost.
 *
 *   GET  /api/targets                         which back ends are reachable, and their tenants
 *   POST /api/analyze?target=&tenant=&channel= forward a batch to POST /v1/analyze as that tenant
 *   GET  /api/received?target=&tenant=        webhook events the mock receiver stored for that tenant
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from "@aws-sdk/client-cognito-identity-provider";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { CHANNEL_OVERRIDE_HEADER, PORTS } from "@risk-monitor/contracts";

export type TargetId = "local" | "aws";

export interface Upstream {
  status: number;
  latency_ms: number;
  body: unknown;
  request_id?: string | null;
}

export interface TargetInfo {
  id: TargetId;
  label: string;
  available: boolean;
  detail: string;
  tenants: string[];
}

interface Target {
  info(): Promise<TargetInfo>;
  analyze(tenant: string, body: string, channel?: string): Promise<Upstream>;
  received(tenant: string): Promise<Upstream>;
}

const TENANT_RE = /^[a-z0-9-]{3,32}$/;
const MAX_BODY_BYTES = 256 * 1024;

const call = async (url: string, init: RequestInit, timeoutMs = 60_000): Promise<Upstream> => {
  const started = performance.now();
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: res.status, latency_ms: Math.round(performance.now() - started), body, request_id: res.headers.get("x-request-id") };
};

/* ------------------------------------------------------------------ */
/* Local docker compose stack                                          */
/* ------------------------------------------------------------------ */
export const localTarget = (
  gateway = process.env.RM_LOCAL_GATEWAY ?? `http://localhost:${PORTS.gateway}`,
  receiver = process.env.RM_LOCAL_RECEIVER ?? `http://localhost:${PORTS.mockWebhook}`,
): Target => {
  // Static dev tokens the local gateway accepts (docker-compose LOCAL_TOKENS).
  const tokens: Record<string, string> = { "acme-bank": "dev-token-acme", "globex-pay": "dev-token-globex" };
  return {
    async info() {
      const base: TargetInfo = { id: "local", label: "Local (docker compose)", available: false, detail: gateway, tenants: Object.keys(tokens) };
      try {
        const r = await fetch(`${gateway}/healthz`, { signal: AbortSignal.timeout(1500) });
        return { ...base, available: r.ok, detail: r.ok ? gateway : `${gateway} answered ${r.status}` };
      } catch {
        return { ...base, detail: `${gateway} is not running (docker compose up -d)` };
      }
    },
    analyze(tenant, body, channel) {
      const token = tokens[tenant];
      if (!token) throw new HttpError(400, `unknown local tenant ${tenant}`);
      return call(`${gateway}/v1/analyze`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(channel ? { [CHANNEL_OVERRIDE_HEADER]: channel } : {}) },
        body,
      });
    },
    received(tenant) {
      return call(`${receiver}/received?tenant_id=${encodeURIComponent(tenant)}`, {}, 10_000);
    },
  };
};

/* ------------------------------------------------------------------ */
/* Deployed AWS stack                                                  */
/* ------------------------------------------------------------------ */
interface AwsConfig {
  apiUrl: string; // ends with /v1/analyze
  tokenUrl: string;
  userPoolId: string;
  receiverUrl: string;
  clients: Record<string, string>; // tenant -> Cognito app client id
}

export const awsTarget = (
  stack = process.env.RM_STACK ?? "RiskMonitorStack",
  region = process.env.AWS_REGION ?? "eu-west-2",
): Target => {
  const cfn = new CloudFormationClient({ region });
  const cognito = new CognitoIdentityProviderClient({ region });
  const secrets = new SecretsManagerClient({ region });
  let config: Promise<AwsConfig> | undefined;
  const tokenCache = new Map<string, { token: string; expiresAt: number }>();
  const keyCache = new Map<string, string>();

  const loadConfig = () =>
    (config ??= (async () => {
      const out = await cfn.send(new DescribeStacksCommand({ StackName: stack }));
      const o = Object.fromEntries((out.Stacks?.[0]?.Outputs ?? []).map((x) => [x.OutputKey, x.OutputValue ?? ""]));
      const need = ["ApiUrl", "TokenEndpoint", "UserPoolId", "MockReceiverUrl", "TenantClients"];
      const missing = need.filter((k) => !o[k]);
      if (missing.length) throw new Error(`stack ${stack} has no output(s) ${missing.join(", ")}`);
      return {
        apiUrl: o.ApiUrl!,
        tokenUrl: o.TokenEndpoint!,
        userPoolId: o.UserPoolId!,
        receiverUrl: o.MockReceiverUrl!,
        clients: JSON.parse(o.TenantClients!) as Record<string, string>,
      };
    })().catch((err: unknown) => {
      config = undefined; // retry next time (e.g. after `aws sso login`)
      throw err;
    }));

  const token = async (tenant: string) => {
    const hit = tokenCache.get(tenant);
    if (hit && hit.expiresAt > Date.now()) return hit.token;
    const c = await loadConfig();
    const clientId = c.clients[tenant];
    if (!clientId) throw new HttpError(400, `no Cognito client for tenant ${tenant}`);
    const desc = await cognito.send(new DescribeUserPoolClientCommand({ UserPoolId: c.userPoolId, ClientId: clientId }));
    const secret = desc.UserPoolClient?.ClientSecret;
    if (!secret) throw new Error(`client ${clientId} has no secret`);
    const res = await fetch(c.tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "risk-monitor/analyze" }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Cognito token endpoint returned ${res.status} for ${tenant}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error(`Cognito returned no access token for ${tenant}`);
    tokenCache.set(tenant, { token: body.access_token, expiresAt: Date.now() + Math.max(0, (body.expires_in ?? 3600) - 60) * 1000 });
    return body.access_token;
  };

  const receiverKey = async (tenant: string) => {
    const hit = keyCache.get(tenant);
    if (hit) return hit;
    const s = await secrets.send(new GetSecretValueCommand({ SecretId: `risk-monitor/webhook-key/${tenant}` }));
    if (!s.SecretString) throw new Error(`no webhook key for ${tenant}`);
    keyCache.set(tenant, s.SecretString);
    return s.SecretString;
  };

  return {
    async info() {
      const base: TargetInfo = { id: "aws", label: `AWS (${stack}, ${region})`, available: false, detail: "", tenants: [] };
      try {
        const c = await loadConfig();
        return { ...base, available: true, detail: new URL(c.apiUrl).host, tenants: Object.keys(c.clients) };
      } catch (err) {
        return { ...base, detail: `cannot read stack outputs: ${(err as Error).name}: ${(err as Error).message}`.slice(0, 300) };
      }
    },
    async analyze(tenant, body, channel) {
      const c = await loadConfig();
      return call(c.apiUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${await token(tenant)}`, "content-type": "application/json", ...(channel ? { [CHANNEL_OVERRIDE_HEADER]: channel } : {}) },
        body,
      });
    },
    async received(tenant) {
      const c = await loadConfig();
      const url = new URL("received", c.receiverUrl.endsWith("/") ? c.receiverUrl : `${c.receiverUrl}/`);
      url.searchParams.set("tenant_id", tenant);
      return call(url.toString(), { headers: { "x-api-key": await receiverKey(tenant) } }, 10_000);
    },
  };
};

/* ------------------------------------------------------------------ */
/* HTTP plumbing                                                       */
/* ------------------------------------------------------------------ */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) reject(new HttpError(413, "body too large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
};

/**
 * The proxy holds real credentials, so another web page open in the same browser must not be able to drive it.
 * Browsers mark cross-site requests with Sec-Fetch-Site; POSTs must also be JSON, which a cross-site page can
 * only send after a CORS preflight that this server never approves.
 */
export const rejectCrossSite = (req: IncomingMessage): HttpError | undefined => {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") return new HttpError(403, "cross-site requests are not allowed");
  if (req.method === "POST" && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
    return new HttpError(415, "content-type must be application/json");
  }
  return undefined;
};

export const createApi = (targets: Record<TargetId, Target>): Connect.NextHandleFunction => async (req, res, next) => {
  const url = new URL(req.url ?? "/", "http://console.local");
  if (!url.pathname.startsWith("/api/")) return next();
  try {
    const rejected = rejectCrossSite(req);
    if (rejected) throw rejected;
    if (url.pathname === "/api/targets" && req.method === "GET") {
      return send(res, 200, { targets: await Promise.all(Object.values(targets).map((t) => t.info())) });
    }
    const target = targets[url.searchParams.get("target") as TargetId];
    if (!target) throw new HttpError(400, "target must be local or aws");
    const tenant = url.searchParams.get("tenant") ?? "";
    if (!TENANT_RE.test(tenant)) throw new HttpError(400, "invalid tenant");

    if (url.pathname === "/api/analyze" && req.method === "POST") {
      const channel = url.searchParams.get("channel") ?? "";
      if (channel && channel !== "stable" && channel !== "canary") throw new HttpError(400, "channel must be stable or canary");
      return send(res, 200, await target.analyze(tenant, await readBody(req), channel || undefined));
    }
    if (url.pathname === "/api/received" && req.method === "GET") {
      return send(res, 200, await target.received(tenant));
    }
    throw new HttpError(404, "not found");
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 502;
    send(res, status, { error: (err as Error).message });
  }
};

/** Vite plugin: serves /api/* from the dev and preview servers. */
export const consoleApi = (): Plugin => {
  const api = createApi({ local: localTarget(), aws: awsTarget() });
  return {
    name: "risk-monitor-console-api",
    configureServer: (server) => void server.middlewares.use(api),
    configurePreviewServer: (server) => void server.middlewares.use(api),
  };
};
