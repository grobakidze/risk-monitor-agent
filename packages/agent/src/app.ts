/**
 * AgentCore Runtime HTTP contract on one port: GET /ping, POST /invocations.
 * A plain node:http server: bedrock-agentcore's BedrockAgentCoreApp (fastify) requires a session id on every
 * invocation and returns `{error: string}` bodies, which doesn't match our ErrorBodySchema contract.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { AgentInvocationSchema, type ErrorBody } from "@risk-monitor/contracts";
import { analyze, type PipelineDeps } from "./pipeline.js";
import { logger } from "./telemetry.js";

export const MAX_BODY_BYTES = 256 * 1024;

const send = (res: ServerResponse, status: number, body: unknown) => {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
};

const sendError = (res: ServerResponse, status: number, code: ErrorBody["error"]["code"], message: string, requestId: string, details?: unknown) =>
  send(res, status, { error: { code, message, request_id: requestId, ...(details !== undefined ? { details } : {}) } } satisfies ErrorBody);

class BodyTooLarge extends Error {}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
};

export const createApp = (deps: PipelineDeps): Server => {
  let inFlight = 0;
  let lastStatusChange = Math.floor(Date.now() / 1000);
  const setInFlight = (d: number) => {
    const before = inFlight > 0;
    inFlight += d;
    if (before !== inFlight > 0) lastStatusChange = Math.floor(Date.now() / 1000);
  };

  return createServer(async (req, res) => {
    const requestId = (req.headers["x-amzn-request-id"] as string | undefined) ?? randomUUID();
    const path = (req.url ?? "/").split("?")[0];
    try {
      if (req.method === "GET" && path === "/ping") {
        return send(res, 200, { status: inFlight > 0 ? "HealthyBusy" : "Healthy", time_of_last_update: lastStatusChange });
      }
      if (req.method !== "POST" || path !== "/invocations") {
        return sendError(res, 404, "validation_error", `no route for ${req.method} ${path}`, requestId);
      }
      let raw: string;
      try {
        raw = await readBody(req);
      } catch (e) {
        if (e instanceof BodyTooLarge) return sendError(res, 413, "payload_too_large", `body exceeds ${MAX_BODY_BYTES} bytes`, requestId);
        throw e;
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return sendError(res, 400, "validation_error", "body is not valid JSON", requestId);
      }
      const maxBatch = deps.config.limits.max_batch;
      const txCount = (json as { transactions?: unknown[] } | null)?.transactions?.length;
      if (typeof txCount === "number" && txCount > maxBatch) {
        return sendError(res, 400, "batch_too_large", `at most ${maxBatch} transactions per request`, requestId);
      }
      const parsed = AgentInvocationSchema.safeParse(json);
      if (!parsed.success) {
        return sendError(res, 400, "validation_error", "invalid invocation body", requestId, parsed.error.issues);
      }
      const ids = parsed.data.transactions.map((t) => t.transaction_id);
      if (new Set(ids).size !== ids.length) {
        return sendError(res, 400, "validation_error", "transaction_id values must be unique within a batch", requestId);
      }
      setInFlight(1);
      try {
        const result = await analyze(parsed.data, deps);
        return send(res, 200, result);
      } finally {
        setInFlight(-1);
      }
    } catch (e) {
      logger.error("invocation_failed", { request_id: requestId, error: (e as Error).message, error_name: (e as Error).name });
      if (!res.headersSent) sendError(res, 500, "agent_error", "the agent failed to process the request", requestId);
      else res.end();
    }
  });
};
