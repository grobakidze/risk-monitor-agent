/**
 * History repository: one item per analysed transaction, keyed by contracts `keys.history`.
 * The agent writes these after each run; the MCP server reads them to build customer profiles.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, type QueryCommandOutput } from "@aws-sdk/lib-dynamodb";
import { keys } from "@risk-monitor/contracts";

/** Stored attributes of a history item (pk/sk come from `keys.history`). */
export interface HistoryRecord {
  tenant_id: string;
  customer_id: string;
  transaction_id: string;
  amount: number;
  currency: string;
  merchant: string;
  /** ISO-8601 UTC timestamp of the transaction. */
  timestamp: string;
  /** Final risk level when written by the agent; absent for seeded history. */
  risk_level?: string;
  run_id?: string;
}

export interface HistoryRepository {
  /** Records for one customer of one tenant with fromIso <= timestamp <= toIso. */
  listForCustomer(tenantId: string, customerId: string, fromIso: string, toIso: string): Promise<HistoryRecord[]>;
}

/** Builds the DynamoDB item (pk/sk + attributes) for a record. Shared by the agent writer and the seed script. */
export const toHistoryItem = (r: HistoryRecord) => ({
  ...keys.history(r.tenant_id, r.customer_id, r.timestamp, r.transaction_id),
  ...r,
});

export class InMemoryHistoryRepository implements HistoryRepository {
  private readonly records: HistoryRecord[] = [];
  constructor(initial: HistoryRecord[] = []) {
    this.records.push(...initial);
  }
  add(...r: HistoryRecord[]) {
    this.records.push(...r);
  }
  async listForCustomer(tenantId: string, customerId: string, fromIso: string, toIso: string) {
    const from = Date.parse(fromIso);
    const to = Date.parse(toIso);
    return this.records.filter((r) => {
      const t = Date.parse(r.timestamp);
      return r.tenant_id === tenantId && r.customer_id === customerId && t >= from && t <= to;
    });
  }
}

export interface DynamoRepoOptions {
  tableName: string;
  region?: string;
  endpoint?: string;
  client?: DynamoDBDocumentClient;
}

export const makeDocumentClient = (opts: { region?: string; endpoint?: string }) =>
  DynamoDBDocumentClient.from(
    new DynamoDBClient({
      ...(opts.region ? { region: opts.region } : {}),
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
    }),
    { marshallOptions: { removeUndefinedValues: true } },
  );

export class DynamoHistoryRepository implements HistoryRepository {
  private readonly doc: DynamoDBDocumentClient;
  constructor(private readonly opts: DynamoRepoOptions) {
    this.doc = opts.client ?? makeDocumentClient(opts);
  }
  async listForCustomer(tenantId: string, customerId: string, fromIso: string, toIso: string) {
    const out: HistoryRecord[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const res: QueryCommandOutput = await this.doc.send(
        new QueryCommand({
          TableName: this.opts.tableName,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
          ExpressionAttributeValues: {
            ":pk": keys.historyPk(tenantId, customerId),
            ":from": `TS#${fromIso}`,
            // "~" sorts after "#<txn id>", so the upper bound includes items at exactly toIso.
            ":to": `TS#${toIso}~`,
          },
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of res.Items ?? []) out.push(item as HistoryRecord);
      startKey = res.LastEvaluatedKey;
    } while (startKey && out.length < 5000);
    return out;
  }
}
