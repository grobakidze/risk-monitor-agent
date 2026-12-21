/**
 * Entry point: API Gateway REST (proxy integration) with a Cognito authorizer.
 * The authorizer has already verified the access token (signature, expiry, scope); we only read its claims.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { API_ENV, CHANNEL_OVERRIDE_HEADER } from "@risk-monitor/contracts";
import type { AnalyzeHandler } from "./core.js";
import { parseCsvSet, resolveCaller } from "./caller.js";
import { defaultAnalyzeHandler } from "./env.js";
import { errorResult } from "./errors.js";
import { corsHeaders, decodeBody, header, newRequestId } from "./http-util.js";

/** Cognito user pool authorizer exposes token claims under authorizer.claims. */
const claimsOf = (event: APIGatewayProxyEvent) =>
  event.requestContext?.authorizer?.claims as Record<string, unknown> | undefined;

export const clientIdFromRestEvent = (event: APIGatewayProxyEvent): string | undefined => {
  const id = claimsOf(event)?.client_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
};

export interface RestHandlerOptions {
  /** App clients whose tokens belong to human users: tenant from the `tenant-<id>` group. */
  consoleClientIds?: ReadonlySet<string>;
  /** Exact browser origins allowed by CORS (the hosted console). */
  corsOrigins?: ReadonlySet<string>;
}

export const createRestHandler =
  (analyze: () => AnalyzeHandler, opts: RestHandlerOptions = {}) =>
  async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    const requestId = event.requestContext?.requestId || newRequestId();
    const cors = corsHeaders(header(event.headers, "origin"), opts.corsOrigins ?? new Set());
    const withCors = (r: APIGatewayProxyResult): APIGatewayProxyResult => ({ ...r, headers: { ...r.headers, ...cors } });

    const who = resolveCaller(claimsOf(event), opts.consoleClientIds ?? new Set());
    if (!who.ok) return withCors(errorResult(who.status, who.code, who.message, requestId));
    return withCors(
      await analyze()({
        clientId: who.caller.clientId,
        userTenantId: who.caller.kind === "user" ? who.caller.tenantId : undefined,
        rawBody: decodeBody(event.body, event.isBase64Encoded),
        requestId,
        requestedChannel: header(event.headers, CHANNEL_OVERRIDE_HEADER),
      }),
    );
  };

export const handler = createRestHandler(defaultAnalyzeHandler, {
  consoleClientIds: parseCsvSet(process.env[API_ENV.CONSOLE_CLIENT_IDS]),
  corsOrigins: parseCsvSet(process.env[API_ENV.CORS_ALLOWED_ORIGINS]),
});
