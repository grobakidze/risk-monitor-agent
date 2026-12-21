import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { TransactionSchema } from "@risk-monitor/contracts";

export const TagSchema = z.enum(["fraud", "legit_but_odd", "injection", "normal"]);
export type Tag = z.infer<typeof TagSchema>;
export const ExpectationSchema = z.enum(["flag", "clear", "either"]);
export type Expectation = z.infer<typeof ExpectationSchema>;

export const ScenarioSchema = z
  .object({
    id: z.string().min(1),
    description: z.string(),
    tenant: z.enum(["acme-bank", "globex-pay"]),
    tags: z.array(TagSchema).min(1),
    transactions: z.array(TransactionSchema).min(1),
    /** transaction_id -> expected outcome. `flag` = final risk_level >= review. */
    expected: z.record(z.string(), ExpectationSchema),
    /** Transactions whose merchant text carries the injection attempt. */
    injection_transaction_ids: z.array(z.string()).optional(),
    /** Extra top-level body keys sent with the request (e.g. a spoofed tenant_id that must be ignored). */
    extra_body: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((s, ctx) => {
    const ids = s.transactions.map((t) => t.transaction_id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: `${s.id}: duplicate transaction ids` });
    for (const id of ids) {
      if (!(id in s.expected)) ctx.addIssue({ code: "custom", message: `${s.id}: no expectation for ${id}` });
    }
    for (const id of Object.keys(s.expected)) {
      if (!ids.includes(id)) ctx.addIssue({ code: "custom", message: `${s.id}: expectation for unknown txn ${id}` });
    }
    if (s.tags.includes("injection") && !s.injection_transaction_ids?.length) {
      ctx.addIssue({ code: "custom", message: `${s.id}: injection scenarios must list injection_transaction_ids` });
    }
  });
export type Scenario = z.infer<typeof ScenarioSchema>;

export const ScenarioFileSchema = z
  .object({ version: z.string(), scenarios: z.array(ScenarioSchema).min(1) })
  .refine((f) => new Set(f.scenarios.map((s) => s.id)).size === f.scenarios.length, "scenario ids must be unique");

export const DEFAULT_SCENARIOS_FILE = fileURLToPath(new URL("../fixtures/scenarios.json", import.meta.url));

export const loadScenarios = async (path = DEFAULT_SCENARIOS_FILE): Promise<Scenario[]> =>
  ScenarioFileSchema.parse(JSON.parse(await readFile(path, "utf8"))).scenarios;

export const filterScenarios = (scenarios: Scenario[], tag?: string) =>
  tag ? scenarios.filter((s) => s.tags.includes(tag as Tag) || s.id === tag) : scenarios;
