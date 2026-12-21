import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
  type InvokeAgentRuntimeCommandInput,
} from "@aws-sdk/client-bedrock-agentcore";
import { ErrorBodySchema, sessionId, type AgentInvocation } from "@risk-monitor/contracts";
import { AgentError, AgentTimeoutError } from "./errors.js";

/** Calls the agent and returns its raw (unvalidated) JSON body. The core validates it. */
export interface AgentInvoker {
  invoke(invocation: AgentInvocation, timeoutMs: number): Promise<unknown>;
}

/** Agent threw ErrorBody { error: { code } }: keep its timeout semantics, everything else is agent_error. */
const errorFromAgentBody = (status: number | undefined, text: string): Error => {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const parsed = ErrorBodySchema.safeParse(parsedBody);
  if (parsed.success) {
    const { code, message } = parsed.data.error;
    if (code === "timeout") return new AgentTimeoutError(`agent reported timeout: ${message}`);
    return new AgentError(`agent error (${code}): ${message}`, status, code);
  }
  return new AgentError(`agent returned status ${status ?? "unknown"}`, status);
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new AgentError("agent returned a non-JSON body");
  }
};

/* ------------------------------------------------------------------ */
/* HTTP: local compose (agent container on :8080)                      */
/* ------------------------------------------------------------------ */
export class HttpAgentInvoker implements AgentInvoker {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async invoke(invocation: AgentInvocation, timeoutMs: number): Promise<unknown> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(new URL("/invocations", this.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(invocation),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      const name = (err as Error | undefined)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new AgentTimeoutError(`agent did not answer within ${timeoutMs} ms`);
      }
      throw new AgentError(`agent unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) throw errorFromAgentBody(res.status, text);
    return parseJson(text);
  }
}

/* ------------------------------------------------------------------ */
/* AgentCore Runtime (AWS)                                             */
/* ------------------------------------------------------------------ */
/** Minimal shape we need from BedrockAgentCoreClient (lets tests pass a mocked client). */
type AgentCoreSender = Pick<BedrockAgentCoreClient, "send">;

/**
 * Joins a body that may be Server-Sent Events into a single payload.
 * [VERIFY] Our agent returns plain JSON (content-type application/json); the SSE branch is only a
 * defensive fallback in case the runtime wraps or streams the response.
 */
export const decodeAgentCoreBody = (text: string, contentType: string | undefined): string => {
  if (!contentType?.includes("text/event-stream")) return text;
  return text
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trimStart())
    .join("");
};

export class AgentCoreInvoker implements AgentInvoker {
  constructor(
    private readonly client: AgentCoreSender,
    private readonly agentRuntimeArn: string,
  ) {}

  /** Exposed for tests: the exact request we send. */
  buildInput(invocation: AgentInvocation): InvokeAgentRuntimeCommandInput {
    return {
      agentRuntimeArn: this.agentRuntimeArn,
      // Endpoint name. Endpoints `stable` / `canary` are created by infra and pinned via config/release.json.
      qualifier: invocation.tenant.channel,
      // >= 33 chars (sessionId pads). [VERIFY] exact AgentCore length constraint.
      runtimeSessionId: sessionId(invocation.tenant.tenant_id, invocation.run_id),
      contentType: "application/json",
      accept: "application/json",
      payload: new TextEncoder().encode(JSON.stringify(invocation)),
    };
  }

  async invoke(invocation: AgentInvocation, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const out = await this.client.send(new InvokeAgentRuntimeCommand(this.buildInput(invocation)), {
        abortSignal: controller.signal,
      });
      if (!out.response) throw new AgentError("AgentCore returned no response body", out.statusCode);
      // SdkStreamMixin: reads the stream fully (also frees the socket).
      const raw = await out.response.transformToString();
      const text = decodeAgentCoreBody(raw, out.contentType);
      // [VERIFY] whether a non-2xx from the container surfaces as statusCode or as a thrown exception.
      if (out.statusCode !== undefined && out.statusCode >= 400) {
        throw errorFromAgentBody(out.statusCode, text);
      }
      return parseJson(text);
    } catch (err) {
      if (err instanceof AgentError || err instanceof AgentTimeoutError) throw err;
      const e = err as Error & { $metadata?: { httpStatusCode?: number } };
      if (controller.signal.aborted || e.name === "AbortError") {
        throw new AgentTimeoutError(`AgentCore did not answer within ${timeoutMs} ms`);
      }
      // Service exceptions (Throttling, Validation, ResourceNotFound, RuntimeClientError, ...).
      throw new AgentError(`AgentCore ${e.name}: ${e.message}`, e.$metadata?.httpStatusCode, e.name);
    } finally {
      clearTimeout(timer);
    }
  }
}
