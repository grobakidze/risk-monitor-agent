import { BatchWriteCommand, PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { keys, type AnalyzeResponse, type Transaction } from "@risk-monitor/contracts";
import { makeDocumentClient, toHistoryItem, type HistoryRecord } from "@risk-monitor/mcp-history";

export interface RunRecord {
  response: AnalyzeResponse;
  createdAt: string;
  auditSeed: number | null;
}

export interface Persistence {
  saveRun(r: RunRecord): Promise<void>;
  saveHistory(tenantId: string, runId: string, txns: Transaction[], riskById: Map<string, string>): Promise<void>;
}

export class DynamoPersistence implements Persistence {
  private readonly doc: DynamoDBDocumentClient;
  constructor(
    private readonly opts: { resultsTable?: string; historyTable?: string; region?: string; endpoint?: string; doc?: DynamoDBDocumentClient },
  ) {
    this.doc =
      opts.doc ??
      makeDocumentClient({
        ...(opts.region ? { region: opts.region } : {}),
        ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      });
  }

  async saveRun({ response, createdAt, auditSeed }: RunRecord) {
    if (!this.opts.resultsTable) return;
    await this.doc.send(
      new PutCommand({
        TableName: this.opts.resultsTable,
        Item: {
          ...keys.run(response.tenant_id, response.run_id, createdAt),
          tenant_id: response.tenant_id,
          run_id: response.run_id,
          created_at: createdAt,
          audit_seed: auditSeed,
          prompt_version: response.prompt_version,
          summary: response.summary,
          findings: response.findings,
          notification: response.notification,
          degraded: response.degraded,
          models: response.models,
        },
      }),
    );
  }

  /**
   * Idempotent per transaction: the sk is TS#<timestamp>#<transaction_id>, so re-analysing the same transaction
   * (e.g. repeated eval runs) overwrites its item instead of adding a new one.
   */
  async saveHistory(tenantId: string, runId: string, txns: Transaction[], riskById: Map<string, string>) {
    if (!this.opts.historyTable) return;
    const items = txns.map((t) => {
      const r: HistoryRecord = {
        tenant_id: tenantId,
        customer_id: t.customer_id,
        transaction_id: t.transaction_id,
        amount: t.amount,
        currency: t.currency,
        merchant: t.merchant,
        timestamp: new Date(t.timestamp).toISOString(),
        run_id: runId,
        ...(riskById.has(t.transaction_id) ? { risk_level: riskById.get(t.transaction_id)! } : {}),
      };
      return toHistoryItem(r);
    });
    for (let i = 0; i < items.length; i += 25) {
      let pending: Record<string, unknown>[] | undefined = items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } }));
      for (let attempt = 0; pending?.length && attempt < 3; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
        const res = await this.doc.send(new BatchWriteCommand({ RequestItems: { [this.opts.historyTable]: pending } }));
        pending = res.UnprocessedItems?.[this.opts.historyTable] as Record<string, unknown>[] | undefined;
      }
      if (pending?.length) throw new Error(`history batch write left ${pending.length} unprocessed items`);
    }
  }
}
