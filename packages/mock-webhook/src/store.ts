import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { RiskDetectedEvent } from "@risk-monitor/contracts";

/** What the mock receiver stores per delivered event. Secrets are never stored, only their presence. */
export interface ReceivedRecord {
  /** Tenant from the URL path (/webhook/{tenant_id}): the delivery target. */
  tenant_id: string;
  event_id: string;
  received_at: string;
  /** Was an x-api-key header sent (API Destination connection auth)? The value is not stored. */
  api_key_present: boolean;
  idempotency_key: string | null;
  /** event.tenant_id === path tenant. false means a cross-tenant delivery (isolation bug). */
  tenant_matches: boolean;
  event: RiskDetectedEvent;
}

export interface ReceiverStore {
  /** Returns false if (tenant_id, event_id) was already stored (idempotent replay). */
  put(record: ReceivedRecord): Promise<boolean>;
  list(tenantId: string): Promise<ReceivedRecord[]>;
  /** Optional: local only. */
  reset?(): Promise<void>;
}

export class MemoryReceiverStore implements ReceiverStore {
  private readonly byTenant = new Map<string, Map<string, ReceivedRecord>>();
  async put(record: ReceivedRecord) {
    let m = this.byTenant.get(record.tenant_id);
    if (!m) this.byTenant.set(record.tenant_id, (m = new Map()));
    if (m.has(record.event_id)) return false;
    m.set(record.event_id, record);
    return true;
  }
  async list(tenantId: string) {
    return [...(this.byTenant.get(tenantId)?.values() ?? [])];
  }
  async reset() {
    this.byTenant.clear();
  }
}

/** AWS: RECEIVED_TABLE, pk TENANT#<id>, sk EVT#<event_id>, conditional put for idempotency. */
export class DynamoReceiverStore implements ReceiverStore {
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async put(record: ReceivedRecord) {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { pk: `TENANT#${record.tenant_id}`, sk: `EVT#${record.event_id}`, ...record },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException || (err as Error)?.name === "ConditionalCheckFailedException") {
        return false;
      }
      throw err;
    }
  }

  async list(tenantId: string) {
    const out: ReceivedRecord[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :evt)",
          ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":evt": "EVT#" },
          ExclusiveStartKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const { pk: _pk, sk: _sk, ...rec } = item;
        out.push(rec as ReceivedRecord);
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }
}
