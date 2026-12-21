/** AWS mock receiver: Lambda Function URL, records into RECEIVED_TABLE. */
import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { handleWebhookRequest, type KeyResolver } from "./core.js";
import { DynamoReceiverStore, type ReceiverStore } from "./store.js";

export const toWebhookRequest = (event: LambdaFunctionURLEvent) => ({
  method: event.requestContext?.http?.method ?? "GET",
  path: event.rawPath ?? "/",
  query: new URLSearchParams(event.rawQueryString ?? ""),
  headers: (event.headers ?? {}) as Record<string, string | undefined>,
  body: event.body == null ? "" : event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body,
});

export const createHandler =
  (getStore: () => ReceiverStore, keyFor?: KeyResolver) =>
  async (event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> =>
    handleWebhookRequest(toWebhookRequest(event), getStore(), console.log, () => new Date(), keyFor);

/**
 * WEBHOOK_KEY_SECRETS = {"<tenant_id>":"<secret arn>"}: the per-tenant x-api-key secrets that the
 * EventBridge Connections send. Values are cached for the life of the execution environment.
 */
export const secretsKeyResolver = (
  secretArns: Record<string, string>,
  client: Pick<SecretsManagerClient, "send"> = new SecretsManagerClient({}),
): KeyResolver => {
  const cache = new Map<string, Promise<string | undefined>>();
  return (tenantId) => {
    const arn = secretArns[tenantId];
    if (!arn) return Promise.resolve(undefined);
    let p = cache.get(tenantId);
    if (!p) {
      p = client.send(new GetSecretValueCommand({ SecretId: arn })).then((r) => r.SecretString);
      p.catch(() => cache.delete(tenantId));
      cache.set(tenantId, p);
    }
    return p;
  };
};

let store: ReceiverStore | undefined;
const keySecrets = process.env.WEBHOOK_KEY_SECRETS;
export const handler = createHandler(() => {
  if (!store) {
    const table = process.env.RECEIVED_TABLE;
    if (!table) throw new Error("RECEIVED_TABLE is required");
    store = new DynamoReceiverStore(DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }), table);
  }
  return store;
}, keySecrets ? secretsKeyResolver(JSON.parse(keySecrets) as Record<string, string>) : undefined);
