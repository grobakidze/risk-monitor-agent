import type { ErrorBody } from "@risk-monitor/contracts";

export type ErrorCode = ErrorBody["error"]["code"];

/** The agent did not answer before the adapter's deadline (or AgentCore reported a timeout). */
export class AgentTimeoutError extends Error {
  override readonly name = "AgentTimeoutError";
}

/** The agent answered with an error, an unparseable body, or a body that breaks the contract. */
export class AgentError extends Error {
  override readonly name = "AgentError";
  constructor(
    message: string,
    readonly upstreamStatus?: number,
    readonly upstreamCode?: string,
  ) {
    super(message);
  }
}

export interface HttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export const JSON_HEADERS = { "content-type": "application/json" } as const;

export const errorResult = (
  statusCode: number,
  code: ErrorCode,
  message: string,
  requestId: string | undefined,
  details?: unknown,
): HttpResult => {
  const body: ErrorBody = {
    error: {
      code,
      message,
      ...(requestId ? { request_id: requestId } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  };
  return {
    statusCode,
    headers: { ...JSON_HEADERS, ...(requestId ? { "x-request-id": requestId } : {}) },
    body: JSON.stringify(body),
  };
};
