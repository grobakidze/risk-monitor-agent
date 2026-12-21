/**
 * A `fetch` that SigV4-signs every request, for the MCP streamable HTTP transport talking to an
 * IAM-authorized AgentCore Gateway. Credentials come from the default provider chain (in AgentCore Runtime:
 * the runtime's execution role).
 *
 * [VERIFY on first deploy] signing name `bedrock-agentcore`: it is the service prefix in the IAM service
 * authorization reference (`bedrock-agentcore:InvokeGateway`) and the gateway host is
 * `<id>.gateway.bedrock-agentcore.<region>.amazonaws.com`; the gateway docs don't state the signing name.
 * Overridable via `service` if it turns out to differ.
 */
import { createHash, createHmac, type Hash as NodeHash, type Hmac } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@smithy/types";

export const GATEWAY_SIGNING_SERVICE = "bedrock-agentcore";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Minimal Checksum/Hash implementation over node:crypto (SignatureV4 needs a sha256 constructor). */
class Sha256 {
  private readonly h: NodeHash | Hmac;
  constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
    this.h =
      secret === undefined
        ? createHash("sha256")
        : createHmac("sha256", typeof secret === "string" ? secret : Buffer.from(secret as ArrayBuffer));
  }
  update(data: string | ArrayBuffer | ArrayBufferView) {
    this.h.update(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer));
  }
  async digest() {
    return new Uint8Array(this.h.digest());
  }
}

const bodyToString = async (body: RequestInit["body"]): Promise<string | undefined> => {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return Buffer.from(body as ArrayBuffer).toString("utf8");
  // Blob / ReadableStream / FormData: buffer via Response (MCP only sends JSON strings, so this is a fallback).
  return new Response(body as ConstructorParameters<typeof Response>[0]).text();
};

export interface SigV4FetchOptions {
  region: string;
  service?: string;
  credentials?: AwsCredentialIdentity | AwsCredentialIdentityProvider;
  /** Underlying fetch (tests). */
  fetch?: FetchLike;
  /** Clock override (tests). */
  now?: () => Date;
}

export const createSigV4Fetch = (opts: SigV4FetchOptions): FetchLike => {
  const signer = new SignatureV4({
    service: opts.service ?? GATEWAY_SIGNING_SERVICE,
    region: opts.region,
    credentials: opts.credentials ?? defaultProvider(),
    sha256: Sha256,
  });
  const doFetch: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  return async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.href);
    const method = (init.method ?? "GET").toUpperCase();
    const body = await bodyToString(init.body);
    const headers: Record<string, string> = { host: url.host };
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const signed = await signer.sign(
      {
        method,
        protocol: url.protocol,
        hostname: url.hostname,
        ...(url.port ? { port: Number(url.port) } : {}),
        path: url.pathname,
        query,
        headers,
        ...(body !== undefined ? { body } : {}),
      },
      opts.now ? { signingDate: opts.now() } : {},
    );
    // `host` is set by fetch itself from the URL; passing it explicitly is rejected by undici.
    const { host: _host, ...outHeaders } = signed.headers as Record<string, string>;
    return doFetch(url, { ...init, method, headers: outHeaders, ...(body !== undefined ? { body } : {}) });
  };
};
