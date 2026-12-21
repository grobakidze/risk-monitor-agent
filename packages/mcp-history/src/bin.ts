#!/usr/bin/env node
import { AGENT_ENV, PORTS } from "@risk-monitor/contracts";
import { DynamoHistoryRepository, InMemoryHistoryRepository, type HistoryRepository } from "./repo.js";
import { startHistoryServer } from "./server.js";

const table = process.env[AGENT_ENV.HISTORY_TABLE];
const repo: HistoryRepository = table
  ? new DynamoHistoryRepository({
      tableName: table,
      ...(process.env.AWS_REGION ? { region: process.env.AWS_REGION } : {}),
      ...(process.env[AGENT_ENV.DYNAMODB_ENDPOINT] ? { endpoint: process.env[AGENT_ENV.DYNAMODB_ENDPOINT] } : {}),
    })
  : new InMemoryHistoryRepository();

const server = await startHistoryServer({
  host: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? PORTS.mcpHistory),
  repo,
});
console.log(JSON.stringify({ level: "info", msg: "mcp_history_listening", url: server.url, table: table ?? "(in-memory)" }));
const stop = () => void server.close().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
