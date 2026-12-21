/**
 * Customer history: MCP client + the LLM-facing `get_customer_history` tool.
 *
 * Security property: the LLM-facing tool takes ONLY `customer_ids`. The tenant id is injected from the trusted
 * invocation context, and ids are restricted to customers in the current batch. The MCP server's own tool
 * (which does take tenant_id) is never registered with the agent directly.
 */
import { z } from "zod";
import { tool } from "@strands-agents/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CustomerHistoryOutputSchema,
  HISTORY_TOOL_NAME,
  hashCustomerId,
  type CustomerProfile,
} from "@risk-monitor/contracts";
import type { Logger } from "../telemetry.js";

export interface HistoryClient {
  /** Throws on transport/server failure. */
  getProfiles(
    tenantId: string,
    customerIds: string[],
    opts?: { lookbackDays?: number; excludeTransactionIds?: string[] },
  ): Promise<CustomerProfile[]>;
  close?(): Promise<void>;
}

export const emptyProfile = (customer_id: string): CustomerProfile => ({
  customer_id,
  transaction_count: 0,
  median_amount: null,
  p95_amount: null,
  known_merchants: [],
  usual_hours_utc: [],
  first_seen: null,
});

/** History client used when no MCP server is configured. */
export class NullHistoryClient implements HistoryClient {
  async getProfiles(_t: string, ids: string[]) {
    return ids.map(emptyProfile);
  }
}

/** MCP v2 client over streamable HTTP. Connects lazily and reconnects after a failure. */
export class McpHistoryClient implements HistoryClient {
  private client: Client | undefined;
  private connecting: Promise<Client> | undefined;

  constructor(
    private readonly url: string,
    private readonly timeoutMs = 4000,
  ) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const c = new Client({ name: "risk-monitor-agent", version: "1.0.0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(this.url)));
      this.client = c;
      return c;
    })().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  async getProfiles(
    tenantId: string,
    customerIds: string[],
    opts: { lookbackDays?: number; excludeTransactionIds?: string[] } = {},
  ): Promise<CustomerProfile[]> {
    try {
      const c = await this.connect();
      const res = await c.callTool(
        {
          name: HISTORY_TOOL_NAME,
          arguments: {
            tenant_id: tenantId,
            customer_ids: customerIds,
            lookback_days: opts.lookbackDays ?? 90,
            ...(opts.excludeTransactionIds?.length ? { exclude_transaction_ids: opts.excludeTransactionIds } : {}),
          },
        },
        { timeout: this.timeoutMs },
      );
      if (res.isError) throw new Error("history tool returned an error result");
      const data =
        res.structuredContent ??
        JSON.parse((res.content as { type: string; text?: string }[]).find((b) => b.type === "text")?.text ?? "{}");
      return CustomerHistoryOutputSchema.parse(data).customers;
    } catch (e) {
      // Drop the connection so the next call reconnects.
      const old = this.client;
      this.client = undefined;
      await old?.close().catch(() => undefined);
      throw e;
    }
  }

  async close() {
    await this.client?.close().catch(() => undefined);
    this.client = undefined;
  }
}

/**
 * Per-request history access: tenant-bound, batch-restricted, cached, fail-soft.
 */
export class HistoryService {
  private readonly cache = new Map<string, CustomerProfile>();
  private readonly batchCustomers: Set<string>;
  public available = true;

  constructor(
    private readonly client: HistoryClient,
    private readonly tenantId: string,
    batchCustomerIds: string[],
    private readonly log: Logger,
    /** Current batch's transaction ids: never counted as the customers' own history. */
    private readonly excludeTransactionIds: string[] = [],
  ) {
    this.batchCustomers = new Set(batchCustomerIds);
  }

  /** Returns profiles for batch customers only; on failure returns empty profiles and the run continues. */
  async get(customerIds: string[]): Promise<CustomerProfile[]> {
    const ids = [...new Set(customerIds)].filter((id) => this.batchCustomers.has(id));
    const missing = ids.filter((id) => !this.cache.has(id));
    if (missing.length) {
      try {
        const profiles = await this.client.getProfiles(this.tenantId, missing, {
          excludeTransactionIds: this.excludeTransactionIds,
        });
        for (const p of profiles) if (this.batchCustomers.has(p.customer_id)) this.cache.set(p.customer_id, p);
      } catch (e) {
        this.available = false;
        this.log.warn("history_unavailable", {
          error: (e as Error).message,
          customers: missing.map((id) => hashCustomerId(this.tenantId, id)),
        });
      }
    }
    return ids.map((id) => this.cache.get(id) ?? emptyProfile(id));
  }

  /** Profiles map for signal computation. */
  async prefetchAll(): Promise<Map<string, CustomerProfile>> {
    const list = await this.get([...this.batchCustomers]);
    return new Map(list.map((p) => [p.customer_id, p]));
  }
}

export const HistoryToolInputSchema = z.object({
  customer_ids: z.array(z.string()).min(1).max(25).describe("Customer ids from this batch"),
});

export const createHistoryTool = (svc: HistoryService) =>
  tool({
    name: HISTORY_TOOL_NAME,
    description:
      "Get each customer's spending profile (transaction count, median and p95 amount, known merchants, usual UTC hours, first seen). " +
      "Only customers in the current batch are available.",
    inputSchema: HistoryToolInputSchema,
    callback: async ({ customer_ids }) => {
      const customers = await svc.get(customer_ids);
      return { customers, ...(svc.available ? {} : { note: "history service unavailable; profiles are empty" }) };
    },
  });
