#!/usr/bin/env node
/**
 * Loads seed/demo-history.json into the history table.
 * Env: HISTORY_TABLE (required), DYNAMODB_ENDPOINT (local), AWS_REGION.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { AGENT_ENV } from "@risk-monitor/contracts";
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

const main = async () => {
  const table = process.env[AGENT_ENV.HISTORY_TABLE];
  if (!table) throw new Error("HISTORY_TABLE is required");
  const file = new URL("../seed/demo-history.json", import.meta.url);
  const { records } = JSON.parse(readFileSync(file, "utf8")) as { records: SeedRecord[] };
  const doc = makeDocumentClient({
    ...(process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {}),
    ...(process.env[AGENT_ENV.DYNAMODB_ENDPOINT] ? { endpoint: process.env[AGENT_ENV.DYNAMODB_ENDPOINT] } : {}),
  });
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
