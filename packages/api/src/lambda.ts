/**
 * Entry point: API Gateway REST (proxy integration) with a Cognito authorizer.
 * The authorizer has already verified the access token; we only read its claims.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import type { AnalyzeHandler } from "./core.js";
import { defaultAnalyzeHandler } from "./env.js";
import { errorResult } from "./errors.js";
import { CHANNEL_OVERRIDE_HEADER } from "@risk-monitor/contracts";
import { decodeBody, header, newRequestId } from "./http-util.js";

export const clientIdFromRestEvent = (event: APIGatewayProxyEvent): string | undefined => {
  // Cognito user pool authorizer exposes token claims under authorizer.claims.
  const claims = event.requestContext?.authorizer?.claims as Record<string, unknown> | undefined;
  const id = claims?.client_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
};

export const createRestHandler =
  (analyze: () => AnalyzeHandler) =>
  async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    const requestId = event.requestContext?.requestId || newRequestId();
    const clientId = clientIdFromRestEvent(event);
    if (!clientId) return errorResult(401, "unauthorized", "missing client_id claim", requestId);
    return analyze()({
      clientId,
      rawBody: decodeBody(event.body, event.isBase64Encoded),
      requestId,
      requestedChannel: header(event.headers, CHANNEL_OVERRIDE_HEADER),
    });
  };

export const handler = createRestHandler(defaultAnalyzeHandler);
