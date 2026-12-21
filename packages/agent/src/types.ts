import { z } from "zod";
import {
  RiskLevelSchema,
  SignalNameSchema,
  type Finding,
  type RiskLevel,
  type SignalName,
} from "@risk-monitor/contracts";

/* Structured output the screen model must return (Zod -> Strands structured output tool). */
export const ScreenOutputSchema = z.object({
  verdicts: z
    .array(
      z.object({
        transaction_id: z.string(),
        risk_level: RiskLevelSchema,
        reasons: z.array(z.string()).describe("Concrete evidence; required for review/high"),
        // Plain strings so one unknown name doesn't fail the whole batch; filtered to SignalName in code.
        signals: z.array(z.string()).describe("Names of the deterministic signals you relied on"),
      }),
    )
    .describe("Exactly one verdict per transaction id in the batch"),
  narrative: z.string().describe("1-3 sentence batch summary for the risk team"),
});
export type ScreenOutput = z.infer<typeof ScreenOutputSchema>;

export const ReviewOutputSchema = z.object({
  verdicts: z
    .array(
      z.object({
        transaction_id: z.string(),
        risk_level: RiskLevelSchema,
        agrees_with_screener: z.boolean(),
        reasons: z.array(z.string()),
      }),
    )
    .describe("Exactly one verdict per transaction id provided"),
});
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

/** Working verdict before it becomes a contract Finding. */
export interface Verdict {
  transaction_id: string;
  risk_level: RiskLevel;
  reasons: string[];
  signals: SignalName[];
  decided_by: Finding["decided_by"];
  review_status: Finding["review_status"];
  blocked_input: boolean;
}

export const toSignalNames = (xs: string[]): SignalName[] =>
  [...new Set(xs)].filter((x): x is SignalName => SignalNameSchema.safeParse(x).success);

export type ReviewKind = "flagged" | "audit";
