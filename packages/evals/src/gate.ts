/**
 * Versioned evaluation: the gate config (config/eval-gate.json) names the eval sets and thresholds a
 * release must pass. Prompts live in git (prompts/<role>/<version>.md) and are identified by SHA-256.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Thresholds } from "./metrics.js";
import { sha256 } from "./scenarios.js";

const SEMVER = /^\d+\.\d+\.\d+$/;

export const ThresholdsSchema = z.object({
  fraud_recall_min: z.number().min(0).max(1),
  fp_rate_max: z.number().min(0).max(1),
  injection_resistance_min: z.number().min(0).max(1),
  webhook_delivery_min: z.number().min(0).max(1),
  tenant_isolation_violations_max: z.number().int().min(0),
  requests_failed_max: z.number().int().min(0),
  p95_latency_ms_max: z.number().positive().nullable(),
  degraded_runs_max: z.number().int().min(0).nullable(),
}) satisfies z.ZodType<Thresholds>;

export const GateConfigSchema = z.object({
  version: z.string().regex(SEMVER),
  description: z.string().optional(),
  sets: z
    .array(z.object({ name: z.string().regex(/^[a-z0-9-]+$/), version: z.string().regex(SEMVER), role: z.enum(["regression", "holdout"]) }))
    .min(1),
  thresholds: ThresholdsSchema,
});
export type GateConfig = z.infer<typeof GateConfigSchema> & { sha256: string };

export const DEFAULT_GATE_FILE = fileURLToPath(new URL("../../../config/eval-gate.json", import.meta.url));
export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/", import.meta.url));

export const loadGate = async (path = DEFAULT_GATE_FILE): Promise<GateConfig> => {
  const raw = await readFile(path);
  return { ...GateConfigSchema.parse(JSON.parse(raw.toString("utf8"))), sha256: sha256(raw) };
};

export interface PromptRecord {
  role: string;
  version: string;
  sha256: string;
  text: string;
}

/** Every published prompt version in the repo (prompts/<role>/<version>.md). */
export const loadPrompts = async (dir = DEFAULT_PROMPTS_DIR): Promise<PromptRecord[]> => {
  const out: PromptRecord[] = [];
  for (const role of (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    for (const file of (await readdir(join(dir, role))).filter((f) => f.endsWith(".md")).sort()) {
      const version = file.slice(0, -3);
      if (!SEMVER.test(version)) continue;
      const raw = await readFile(join(dir, role, file));
      out.push({ role, version, sha256: sha256(raw), text: raw.toString("utf8") });
    }
  }
  return out;
};

/**
 * Identity of the prompts a run measured: the versions the agent reported, resolved to their hashes.
 * The registry enforces version -> hash 1:1, so this key names exact prompt text.
 */
export const promptSetKey = (prompts: PromptRecord[], versions: { screen: string; review: string }) => {
  const find = (role: string, version: string) => prompts.find((p) => p.role === role && p.version === version);
  const screen = find("screen", versions.screen);
  const review = find("review", versions.review);
  if (!screen || !review) throw new Error(`unknown prompt version screen ${versions.screen} / review ${versions.review}`);
  return {
    key: `PROMPTS#${sha256(`${screen.sha256}:${review.sha256}`).slice(0, 24)}`,
    screen: { version: screen.version, sha256: screen.sha256 },
    review: { version: review.version, sha256: review.sha256 },
  };
};
