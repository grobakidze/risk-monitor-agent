import { describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
  ThrottlingException,
} from "@aws-sdk/client-bedrock-agentcore";
import { sessionId, type AgentInvocation } from "@risk-monitor/contracts";
import { AgentCoreInvoker, HttpAgentInvoker, decodeAgentCoreBody } from "./invokers.js";
import { AgentError, AgentTimeoutError } from "./errors.js";
import { acme, globex, okResponse, txn } from "../test/fixtures.js";

const ARN = "arn:aws:bedrock-agentcore:eu-west-2:123456789012:runtime/risk_monitor-abc";

const invocation = (tenant = acme): AgentInvocation => ({
  run_id: "run_x_1",
  tenant: {
    tenant_id: tenant.tenant_id,
    channel: tenant.channel,
    notify_threshold: tenant.notify_threshold,
    merchant_watchlist: tenant.merchant_watchlist,
  },
  transactions: [{ ...txn(), currency: "GBP" }],
  deadline_epoch_ms: Date.now() + 10_000,
});

/** Stand-in for the SDK's SdkStream: a chunked async source with the mixin's transformToString. */
const sdkStream = (text: string) => {
  const chunks = [text.slice(0, 7), text.slice(7)];
  const stream = {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield new TextEncoder().encode(c);
    },
    async transformToString() {
      let s = "";
      for await (const c of stream) s += new TextDecoder().decode(c);
      return s;
    },
  };
  return stream as never;
};

describe("AgentCoreInvoker", () => {
  it("builds InvokeAgentRuntime with ARN, qualifier=channel, session id >= 33 chars and JSON payload", async () => {
    const mock = mockClient(BedrockAgentCoreClient);
    const inv = invocation(globex);
    mock.on(InvokeAgentRuntimeCommand).resolves({
      contentType: "application/json",
      statusCode: 200,
      response: sdkStream(JSON.stringify(okResponse(inv))),
    });
    const invoker = new AgentCoreInvoker(new BedrockAgentCoreClient({ region: "eu-west-2" }), ARN);
    const out = await invoker.invoke(inv, 5_000);

    expect(out).toEqual(okResponse(inv));
    const calls = mock.commandCalls(InvokeAgentRuntimeCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]!.args[0].input;
    expect(input.agentRuntimeArn).toBe(ARN);
    expect(input.qualifier).toBe("canary");
    expect(input.runtimeSessionId).toBe(sessionId("globex-pay", "run_x_1"));
    expect(input.runtimeSessionId!.length).toBeGreaterThanOrEqual(33);
    expect(input.contentType).toBe("application/json");
    expect(JSON.parse(new TextDecoder().decode(input.payload as Uint8Array))).toEqual(inv);
    mock.restore();
  });

  it("uses qualifier=stable for stable tenants", () => {
    const invoker = new AgentCoreInvoker(new BedrockAgentCoreClient({ region: "eu-west-2" }), ARN);
    expect(invoker.buildInput(invocation(acme)).qualifier).toBe("stable");
  });

  it("maps an agent error body (statusCode >= 400) to AgentError / AgentTimeoutError", async () => {
    const mock = mockClient(BedrockAgentCoreClient);
    const invoker = new AgentCoreInvoker(new BedrockAgentCoreClient({ region: "eu-west-2" }), ARN);
    mock.on(InvokeAgentRuntimeCommand).resolvesOnce({
      contentType: "application/json",
      statusCode: 500,
      response: sdkStream(JSON.stringify({ error: { code: "internal", message: "x" } })),
    }).resolvesOnce({
      contentType: "application/json",
      statusCode: 504,
      response: sdkStream(JSON.stringify({ error: { code: "timeout", message: "x" } })),
    });
    await expect(invoker.invoke(invocation(), 5_000)).rejects.toBeInstanceOf(AgentError);
    await expect(invoker.invoke(invocation(), 5_000)).rejects.toBeInstanceOf(AgentTimeoutError);
    mock.restore();
  });

  it("maps SDK exceptions to AgentError with the exception name", async () => {
    const mock = mockClient(BedrockAgentCoreClient);
    mock.on(InvokeAgentRuntimeCommand).rejects(new ThrottlingException({ message: "slow down", $metadata: {} }));
    const invoker = new AgentCoreInvoker(new BedrockAgentCoreClient({ region: "eu-west-2" }), ARN);
    await expect(invoker.invoke(invocation(), 5_000)).rejects.toMatchObject({
      name: "AgentError",
      upstreamCode: "ThrottlingException",
    });
    mock.restore();
  });

  it("maps an abort to AgentTimeoutError", async () => {
    const send = vi.fn(
      (_cmd: unknown, opts: { abortSignal: AbortSignal }) =>
        new Promise((_, reject) =>
          opts.abortSignal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        ),
    );
    const invoker = new AgentCoreInvoker({ send } as never, ARN);
    await expect(invoker.invoke(invocation(), 20)).rejects.toBeInstanceOf(AgentTimeoutError);
  });

  it("rejects a non-JSON body as AgentError", async () => {
    const mock = mockClient(BedrockAgentCoreClient);
    mock.on(InvokeAgentRuntimeCommand).resolves({ contentType: "text/plain", statusCode: 200, response: sdkStream("oops") });
    const invoker = new AgentCoreInvoker(new BedrockAgentCoreClient({ region: "eu-west-2" }), ARN);
    await expect(invoker.invoke(invocation(), 5_000)).rejects.toBeInstanceOf(AgentError);
    mock.restore();
  });

  it("decodes an SSE-framed body defensively", () => {
    expect(decodeAgentCoreBody('data: {"a":\ndata: 1}\n\n', "text/event-stream")).toBe('{"a":1}');
    expect(decodeAgentCoreBody('{"a":1}', "application/json")).toBe('{"a":1}');
  });
});

describe("HttpAgentInvoker", () => {
  it("POSTs the invocation to /invocations and returns the JSON", async () => {
    const inv = invocation();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(okResponse(inv)), { status: 200 }));
    const out = await new HttpAgentInvoker("http://agent:8080", fetchImpl as typeof fetch).invoke(inv, 1000);
    expect(out).toEqual(okResponse(inv));
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("http://agent:8080/invocations");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(inv);
  });

  it("maps HTTP errors and timeouts", async () => {
    const err = vi.fn(async () => new Response(JSON.stringify({ error: { code: "internal", message: "x" } }), { status: 500 }));
    await expect(new HttpAgentInvoker("http://a", err as typeof fetch).invoke(invocation(), 1000)).rejects.toBeInstanceOf(AgentError);

    const agentTimeout = vi.fn(async () => new Response(JSON.stringify({ error: { code: "timeout", message: "x" } }), { status: 504 }));
    await expect(new HttpAgentInvoker("http://a", agentTimeout as typeof fetch).invoke(invocation(), 1000)).rejects.toBeInstanceOf(AgentTimeoutError);

    const slow = vi.fn(
      (_u: unknown, init: RequestInit) =>
        new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    await expect(new HttpAgentInvoker("http://a", slow as typeof fetch).invoke(invocation(), 20)).rejects.toBeInstanceOf(AgentTimeoutError);

    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(new HttpAgentInvoker("http://a", down as typeof fetch).invoke(invocation(), 1000)).rejects.toBeInstanceOf(AgentError);
  });
});
