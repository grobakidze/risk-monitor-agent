import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { TenantProfileSchema, type TenantProfile } from "@risk-monitor/contracts";

/**
 * Resolves the authenticated caller to a tenant profile. The request body is never consulted:
 * machine clients by their verified client id, console users by the tenant group in their verified token.
 */
export interface TenantStore {
  findByClientId(clientId: string): Promise<TenantProfile | undefined>;
  findByTenantId(tenantId: string): Promise<TenantProfile | undefined>;
}

const findIn = (profiles: TenantProfile[], clientId: string) =>
  profiles.find((p) => p.client_ids.includes(clientId));
const findById = (profiles: TenantProfile[], tenantId: string) => profiles.find((p) => p.tenant_id === tenantId);

/** Default local file: <repo>/config/tenants.local.json (works from src/ and dist/). */
export const DEFAULT_TENANTS_FILE = fileURLToPath(
  new URL("../../../config/tenants.local.json", import.meta.url),
);

export class StaticTenantStore implements TenantStore {
  constructor(private readonly profiles: TenantProfile[]) {}
  async findByClientId(clientId: string) {
    return findIn(this.profiles, clientId);
  }
  async findByTenantId(tenantId: string) {
    return findById(this.profiles, tenantId);
  }
}

/** Local mode: JSON array of TenantProfile, loaded once. */
export class FileTenantStore implements TenantStore {
  private loaded?: Promise<TenantProfile[]>;
  constructor(private readonly path: string = DEFAULT_TENANTS_FILE) {}
  private load() {
    return (this.loaded ??= readFile(this.path, "utf8").then((raw) =>
      TenantProfileSchema.array().parse(JSON.parse(raw)),
    ));
  }
  async findByClientId(clientId: string) {
    return findIn(await this.load(), clientId);
  }
  async findByTenantId(tenantId: string) {
    return findById(await this.load(), tenantId);
  }
}

/**
 * AWS mode: profiles live in the tenants table at keys.tenant(id) = { pk: TENANT#<id>, sk: PROFILE }.
 * The table is tiny (one item per tenant), so we scan all profiles and cache them in memory for
 * `ttlMs` (60 s). A client id that is not found triggers at most one refresh per TTL window.
 */
export class DynamoTenantStore implements TenantStore {
  private cache?: { at: number; profiles: TenantProfile[] };
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly ttlMs = 60_000,
    private readonly clock: () => number = Date.now,
  ) {}

  private async load(): Promise<TenantProfile[]> {
    const profiles: TenantProfile[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: "begins_with(pk, :p) AND sk = :s",
          ExpressionAttributeValues: { ":p": "TENANT#", ":s": "PROFILE" },
          ExclusiveStartKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const parsed = TenantProfileSchema.safeParse(item);
        if (parsed.success) profiles.push(parsed.data);
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return profiles;
  }

  private async profiles(): Promise<TenantProfile[]> {
    const now = this.clock();
    if (!this.cache || now - this.cache.at >= this.ttlMs) {
      this.cache = { at: now, profiles: await this.load() };
    }
    return this.cache.profiles;
  }

  async findByClientId(clientId: string) {
    return findIn(await this.profiles(), clientId);
  }

  async findByTenantId(tenantId: string) {
    return findById(await this.profiles(), tenantId);
  }
}
