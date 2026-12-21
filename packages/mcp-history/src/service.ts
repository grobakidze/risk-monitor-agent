/**
 * Transport-agnostic history service: used by the MCP server (embedded / compose) and by the
 * AgentCore Gateway Lambda target. Deliberately free of MCP imports so the Lambda bundle stays small.
 */
import { z } from "zod";
import { CustomerHistoryInputSchema, type CustomerHistoryInput, type CustomerHistoryOutput } from "@risk-monitor/contracts";
import { computeProfile } from "./profile.js";
import type { HistoryRepository } from "./repo.js";

/**
 * Contract input plus an optional, backward-compatible `exclude_transaction_ids`: the agent passes the current
 * batch's ids so re-analysed transactions (e.g. repeated eval runs) never count as their own history.
 * [Request to lead] fold this optional field into CustomerHistoryInputSchema.
 */
export const HistoryToolServerInputSchema = CustomerHistoryInputSchema.extend({
  exclude_transaction_ids: z.array(z.string()).max(100).optional(),
});
export type HistoryToolServerInput = z.infer<typeof HistoryToolServerInputSchema>;

export interface HistoryServiceOptions {
  repo: HistoryRepository;
  /** Clock override for tests. */
  now?: () => Date;
}

/** Pure service function behind the MCP tool (also unit-testable without MCP). */
export const getCustomerHistory = async (
  input: CustomerHistoryInput & { exclude_transaction_ids?: string[] | undefined },
  { repo, now = () => new Date() }: HistoryServiceOptions,
): Promise<CustomerHistoryOutput> => {
  const to = now();
  const from = new Date(to.getTime() - input.lookback_days * 86_400_000);
  const ids = [...new Set(input.customer_ids)];
  const exclude = new Set(input.exclude_transaction_ids ?? []);
  const customers = await Promise.all(
    ids.map(async (id) =>
      computeProfile(
        id,
        (await repo.listForCustomer(input.tenant_id, id, from.toISOString(), to.toISOString())).filter(
          (r) => !exclude.has(r.transaction_id),
        ),
      ),
    ),
  );
  return { customers };
};
