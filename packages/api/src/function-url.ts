/**
 * Entry point: Lambda Function URL (fallback front door, AuthType NONE).
 * There is no authorizer in front, so the Cognito access token is verified here.
 */
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from "aws-lambda";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { API_ENV, CHANNEL_OVERRIDE_HEADER } from "@risk-monitor/contracts";
import type { AnalyzeHandler } from "./core.js";
import { parseCsvSet, resolveCaller } from "./caller.js";
import { defaultAnalyzeHandler } from "./env.js";
import { errorResult, type HttpResult } from "./errors.js";
import { bearerToken, decodeBody, header, newRequestId } from "./http-util.js";

/** The OAuth scope API Gateway's Cognito authorizer requires on POST /v1/analyze (infra: risk-monitor/analyze). */
export const ANALYZE_SCOPE = "risk-monitor/analyze";

/** The bit of CognitoJwtVerifier we use (mockable). */
export interface AccessTokenVerifier {
  verify(token: string): Promise<Record<string, unknown>>;
}

export const verifierFromEnv = (env: Record<string, string | undefined> = process.env): AccessTokenVerifier => {
  const userPoolId = env[API_ENV.COGNITO_USER_POOL_ID];
  const machine = [...parseCsvSet(env[API_ENV.COGNITO_CLIENT_IDS])];
  if (!userPoolId || machine.length === 0) {
    throw new Error("COGNITO_USER_POOL_ID and COGNITO_CLIENT_IDS are required");
  }
  // Access tokens carry `client_id` (no `aud`). Console (user) clients are accepted too; their tenant
  // comes from the group claim (caller.ts).
  const clientIds = [...new Set([...machine, ...parseCsvSet(env[API_ENV.CONSOLE_CLIENT_IDS])])];
  // Same scope API Gateway's authorizer requires, so both front doors accept exactly the same tokens.
  return CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId: clientIds, scope: ANALYZE_SCOPE });
};

export const createFunctionUrlHandler = (
  getVerifier: () => AccessTokenVerifier,
  analyze: () => AnalyzeHandler,
  consoleClientIds: ReadonlySet<string> = new Set(),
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
    let payload: Record<string, unknown>;
    try {
      payload = await getVerifier().verify(token);
      if (typeof payload.client_id !== "string" || !payload.client_id) throw new Error("no client_id");
    } catch {
      return errorResult(401, "unauthorized", "invalid or expired token", requestId);
    }
    const who = resolveCaller(payload, consoleClientIds);
    if (!who.ok) return errorResult(who.status, who.code, who.message, requestId);

    return analyze()({
      clientId: who.caller.clientId,
      userTenantId: who.caller.kind === "user" ? who.caller.tenantId : undefined,
      rawBody: decodeBody(event.body, event.isBase64Encoded),
      requestId,
      requestedChannel: header(event.headers, CHANNEL_OVERRIDE_HEADER),
    });
  };
};

let verifier: AccessTokenVerifier | undefined;
export const handler = createFunctionUrlHandler(
  () => (verifier ??= verifierFromEnv()),
  defaultAnalyzeHandler,
  parseCsvSet(process.env[API_ENV.CONSOLE_CLIENT_IDS]),
);
