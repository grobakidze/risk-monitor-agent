/**
 * Entry point: Lambda Function URL (fallback front door, AuthType NONE).
 * There is no authorizer in front, so the Cognito access token is verified here.
 */
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from "aws-lambda";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { API_ENV, CHANNEL_OVERRIDE_HEADER } from "@risk-monitor/contracts";
import type { AnalyzeHandler } from "./core.js";
import { defaultAnalyzeHandler } from "./env.js";
import { errorResult, type HttpResult } from "./errors.js";
import { bearerToken, decodeBody, header, newRequestId } from "./http-util.js";

/** The bit of CognitoJwtVerifier we use (mockable). */
export interface AccessTokenVerifier {
  verify(token: string): Promise<{ client_id?: unknown }>;
}

export const verifierFromEnv = (env: Record<string, string | undefined> = process.env): AccessTokenVerifier => {
  const userPoolId = env[API_ENV.COGNITO_USER_POOL_ID];
  const clientIds = (env[API_ENV.COGNITO_CLIENT_IDS] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!userPoolId || clientIds.length === 0) {
    throw new Error("COGNITO_USER_POOL_ID and COGNITO_CLIENT_IDS are required");
  }
  // Access tokens from the client-credentials grant carry `client_id` (no `aud`).
  return CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId: clientIds });
};

export const createFunctionUrlHandler = (
  getVerifier: () => AccessTokenVerifier,
  analyze: () => AnalyzeHandler,
) => {
  return async (event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> => {
    const requestId = event.requestContext?.requestId || newRequestId();
    const method = event.requestContext?.http?.method ?? "GET";
    const path = event.rawPath ?? "/";

    if (path !== "/v1/analyze") {
      return errorResult(404, "validation_error", "not found", requestId) satisfies HttpResult;
    }
    if (method !== "POST") {
      const r = errorResult(405, "validation_error", "method not allowed", requestId);
      return { ...r, headers: { ...r.headers, allow: "POST" } };
    }

    const token = bearerToken(header(event.headers, "authorization"));
    if (!token) return errorResult(401, "unauthorized", "missing bearer token", requestId);
    let clientId: string;
    try {
      const payload = await getVerifier().verify(token);
      if (typeof payload.client_id !== "string" || !payload.client_id) throw new Error("no client_id");
      clientId = payload.client_id;
    } catch {
      return errorResult(401, "unauthorized", "invalid or expired token", requestId);
    }

    return analyze()({
      clientId,
      rawBody: decodeBody(event.body, event.isBase64Encoded),
      requestId,
      requestedChannel: header(event.headers, CHANNEL_OVERRIDE_HEADER),
    });
  };
};

let verifier: AccessTokenVerifier | undefined;
export const handler = createFunctionUrlHandler(() => (verifier ??= verifierFromEnv()), defaultAnalyzeHandler);
