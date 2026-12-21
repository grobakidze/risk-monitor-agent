/** AWS mock receiver: Lambda Function URL, records into RECEIVED_TABLE. */
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handleWebhookRequest } from "./core.js";
import { DynamoReceiverStore, type ReceiverStore } from "./store.js";

export const toWebhookRequest = (event: LambdaFunctionURLEvent) => ({
  method: event.requestContext?.http?.method ?? "GET",
  path: event.rawPath ?? "/",
  query: new URLSearchParams(event.rawQueryString ?? ""),
  headers: (event.headers ?? {}) as Record<string, string | undefined>,
  body: event.body == null ? "" : event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body,
});

export const createHandler =
  (getStore: () => ReceiverStore) =>
  async (event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> =>
    handleWebhookRequest(toWebhookRequest(event), getStore());

let store: ReceiverStore | undefined;
export const handler = createHandler(() => {
  if (!store) {
    const table = process.env.RECEIVED_TABLE;
    if (!table) throw new Error("RECEIVED_TABLE is required");
    store = new DynamoReceiverStore(DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }), table);
  }
  return store;
});
