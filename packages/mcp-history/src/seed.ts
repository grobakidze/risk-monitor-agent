#!/usr/bin/env node
/**
 * Loads seed/demo-history.json into the history table.
 * Env: HISTORY_TABLE (required), RESULTS_TABLE (optional, for --create-tables), DYNAMODB_ENDPOINT (local), AWS_REGION.
 * Flags: --create-tables  create HISTORY_TABLE / RESULTS_TABLE (pk/sk strings, on-demand) if missing. For local use;
 *        in AWS the tables come from CDK.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CreateTableCommand, DynamoDBClient, ResourceInUseException } from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { AGENT_ENV, keys } from "@risk-monitor/contracts";
import { makeDocumentClient, toHistoryItem, type HistoryRecord } from "./repo.js";

interface SeedRecord extends Omit<HistoryRecord, "timestamp"> {
  days_ago: number;
  time_utc: string;
}

export const materialise = (records: SeedRecord[], now = new Date()): HistoryRecord[] =>
  records.map(({ days_ago, time_utc, ...r }) => {
    const day = new Date(now.getTime() - days_ago * 86_400_000).toISOString().slice(0, 10);
    return { ...r, timestamp: new Date(`${day}T${time_utc}Z`).toISOString() };
  });

/** Creates a pk/sk table; returns false if it already exists. */
export const createTableIfMissing = async (client: DynamoDBClient, name: string): Promise<boolean> => {
  try {
    await client.send(
      new CreateTableCommand({
        TableName: name,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
    return true;
  } catch (e) {
    if (e instanceof ResourceInUseException || (e as Error).name === "ResourceInUseException") return false;
    throw e;
  }
};

/**
 * Seed timestamps are relative to "now", so re-seeding on another day would create new sort keys. Delete the
 * previous seed items (transaction_id "seed-*") for the seeded customers first, so re-seeding is idempotent.
 */
export const deletePreviousSeed = async (doc: DynamoDBDocumentClient, table: string, customers: { tenant_id: string; customer_id: string }[]) => {
  let deleted = 0;
  for (const c of customers) {
    let startKey: Record<string, unknown> | undefined;
    do {
      const res = await doc.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": keys.historyPk(c.tenant_id, c.customer_id) },
          ProjectionExpression: "pk, sk, transaction_id",
          ExclusiveStartKey: startKey,
        }),
      );
      const stale = (res.Items ?? []).filter((i) => String(i.transaction_id ?? "").startsWith("seed-"));
      for (let i = 0; i < stale.length; i += 25) {
        await doc.send(
          new BatchWriteCommand({
            RequestItems: { [table]: stale.slice(i, i + 25).map((it) => ({ DeleteRequest: { Key: { pk: it.pk, sk: it.sk } } })) },
          }),
        );
      }
      deleted += stale.length;
      startKey = res.LastEvaluatedKey;
    } while (startKey);
  }
  return deleted;
};

const main = async () => {
  const table = process.env[AGENT_ENV.HISTORY_TABLE];
  if (!table) throw new Error("HISTORY_TABLE is required");
  const file = new URL("../seed/demo-history.json", import.meta.url);
  const { records } = JSON.parse(readFileSync(file, "utf8")) as { records: SeedRecord[] };
  const clientOpts = {
    ...(process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {}),
    ...(process.env[AGENT_ENV.DYNAMODB_ENDPOINT] ? { endpoint: process.env[AGENT_ENV.DYNAMODB_ENDPOINT] } : {}),
  };
  if (process.argv.includes("--create-tables")) {
    const raw = new DynamoDBClient(clientOpts);
    for (const t of [table, process.env[AGENT_ENV.RESULTS_TABLE]].filter((x): x is string => !!x)) {
      const created = await createTableIfMissing(raw, t);
      console.log(JSON.stringify({ level: "info", msg: created ? "table_created" : "table_exists", table: t }));
    }
  }
  const doc = makeDocumentClient(clientOpts);
  const customers = [...new Map(records.map((r) => [`${r.tenant_id}/${r.customer_id}`, r])).values()];
  const deleted = await deletePreviousSeed(doc, table, customers);
  if (deleted) console.log(JSON.stringify({ level: "info", msg: "previous_seed_deleted", items: deleted }));
  const items = materialise(records).map(toHistoryItem);
  for (let i = 0; i < items.length; i += 25) {
    let pending: Record<string, unknown>[] | undefined = items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } }));
    for (let attempt = 0; pending?.length && attempt < 5; attempt++) {
      const res = await doc.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
      pending = res.UnprocessedItems?.[table] as Record<string, unknown>[] | undefined;
      if (pending?.length) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
    if (pending?.length) throw new Error(`failed to write ${pending.length} items`);
  }
  console.log(JSON.stringify({ level: "info", msg: "seeded", table, items: items.length }));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
