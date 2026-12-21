/**
 * Local front door (docker compose / dev): same core as the Lambdas.
 * Static bearer tokens stand in for Cognito: LOCAL_TOKENS = {"<token>":"<client_id>"}.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { API_ENV, CHANNEL_OVERRIDE_HEADER, PORTS } from "@risk-monitor/contracts";
import { MAX_BODY_BYTES, type AnalyzeHandler } from "./core.js";
import { defaultAnalyzeHandler } from "./env.js";
import { errorResult, type HttpResult } from "./errors.js";
import { bearerToken, newRequestId } from "./http-util.js";
import { jsonLogger } from "./log.js";

export const DEFAULT_LOCAL_TOKENS: Record<string, string> = {
  "dev-token-acme": "local-acme-client",
  "dev-token-globex": "local-globex-client",
};
export const ALLOWED_ORIGINS = [`http://localhost:${PORTS.console}`, `http://127.0.0.1:${PORTS.console}`];

export const parseLocalTokens = (raw: string | undefined): Record<string, string> => {
  if (!raw) return DEFAULT_LOCAL_TOKENS;
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("LOCAL_TOKENS must be a JSON object");
  return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "string")) as Record<string, string>;
};

class BodyTooLarge extends Error {}

const readBody = (req: IncomingMessage, limit: number) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.resume(); // drain without buffering
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

export interface GatewayOptions {
  tokens: Record<string, string>;
  analyze: () => AnalyzeHandler;
}

export const createGateway = ({ tokens, analyze }: GatewayOptions): Server =>
  createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const origin = req.headers.origin;
    const cors: Record<string, string> =
      origin && ALLOWED_ORIGINS.includes(origin)
        ? {
            "access-control-allow-origin": origin,
            "access-control-allow-methods": "POST, GET, OPTIONS",
            "access-control-allow-headers": `authorization, content-type, ${CHANNEL_OVERRIDE_HEADER}`,
            "access-control-expose-headers": "x-request-id",
            "access-control-max-age": "600",
            vary: "origin",
          }
        : {};
    const send = (r: HttpResult) => {
      res.writeHead(r.statusCode, { ...r.headers, ...cors });
      res.end(r.body);
    };

    const url = new URL(req.url ?? "/", "http://localhost");
    const requestId = (req.headers["x-request-id"] as string | undefined) || newRequestId();
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (url.pathname === "/healthz" && req.method === "GET") {
        return send({ statusCode: 200, headers: { "content-type": "application/json" }, body: '{"status":"ok"}' });
      }
      if (url.pathname !== "/v1/analyze") return send(errorResult(404, "validation_error", "not found", requestId));
      if (req.method !== "POST") return send(errorResult(405, "validation_error", "method not allowed", requestId));

      const token = bearerToken(req.headers.authorization);
      const clientId = token ? tokens[token] : undefined;
      if (!clientId) return send(errorResult(401, "unauthorized", "missing or invalid bearer token", requestId));

      let rawBody: string;
      try {
        rawBody = await readBody(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLarge) {
          return send(errorResult(413, "payload_too_large", `request body exceeds ${MAX_BODY_BYTES} bytes`, requestId));
        }
        throw err;
      }
      send(
        await analyze()({
          clientId,
          rawBody,
          requestId,
          requestedChannel: req.headers[CHANNEL_OVERRIDE_HEADER] as string | undefined,
        }),
      );
    } catch {
      send(errorResult(500, "internal", "internal error", requestId));
    }
  });

/* Run directly: node dist/local-gateway.js */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || PORTS.gateway;
  const tokens = parseLocalTokens(process.env[API_ENV.LOCAL_TOKENS]);
  const log = jsonLogger({ service: "risk-monitor-gateway" });
  createGateway({ tokens, analyze: defaultAnalyzeHandler }).listen(port, () =>
    log.log("info", "gateway listening", {
      port,
      invoke_mode: process.env[API_ENV.INVOKE_MODE] ?? "http",
      agent_http_url: process.env[API_ENV.AGENT_HTTP_URL] ?? "http://localhost:8080",
      clients: Object.values(tokens),
    }),
  );
}
