/**
 * Prompt and eval registry (DynamoDB). Git stays the source of truth; the pipeline publishes here.
 *
 *   prompts    pk = "<role>#<version>"        write-once: text + sha256 (+ git sha). Same version, other hash = error.
 *   eval-sets  pk = "<name>#<version>"        write-once: scenarios + sha256.
 *   eval-runs  pk = "PROMPTS#<hash>"          one item per gate run per set: metrics, checks, thresholds,
 *              sk = "<finished_at>#<set>"     set hash, models, runtime version, ring, git sha, CI run link.
 *              GSI by-eval-set: eval_set ("holdout@1.0.0") + finished_at, to compare prompts on one set.
 *
 *   node dist/registry.js register             publish every prompt version and eval set in the repo
 *   node dist/registry.js history [--prompt screen@1.0.1] [--set holdout@1.0.0]
 */
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadPrompts, promptSetKey, type PromptRecord } from "./gate.js";
import type { Check, Metrics } from "./metrics.js";
import { loadSet, SETS_DIR, type EvalSet } from "./scenarios.js";

export const REGISTRY_TABLES = {
  prompts: process.env.PROMPTS_TABLE ?? "risk-monitor-prompts",
  evalSets: process.env.EVAL_SETS_TABLE ?? "risk-monitor-eval-sets",
  evalRuns: process.env.EVAL_RUNS_TABLE ?? "risk-monitor-eval-runs",
};
export const EVAL_RUNS_BY_SET_INDEX = "by-eval-set";

export type Doc = Pick<DynamoDBDocumentClient, "send">;
export const docClient = (): Doc =>
  DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });

export class ImmutableVersionError extends Error {}

/** Put once; re-publishing the same content is a no-op, different content under the same key is an error. */
export const putOnce = async (db: Doc, table: string, item: { pk: string; sha256: string } & Record<string, unknown>) => {
  try {
    await db.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: "attribute_not_exists(pk)" }));
    return "created" as const;
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException) && (err as Error).name !== "ConditionalCheckFailedException") throw err;
    const existing = await db.send(new GetCommand({ TableName: table, Key: { pk: item.pk }, ProjectionExpression: "sha256" }));
    if (existing.Item?.sha256 === item.sha256) return "unchanged" as const;
    throw new ImmutableVersionError(
      `${table}: ${item.pk} is already published with sha256 ${String(existing.Item?.sha256).slice(0, 12)}…, ` +
        `this content is ${item.sha256.slice(0, 12)}…. Published versions are immutable: bump the version.`,
    );
  }
};

export const listSets = async (dir = SETS_DIR): Promise<EvalSet[]> => {
  const out: EvalSet[] = [];
  for (const name of (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    for (const f of (await readdir(`${dir}/${name}`)).filter((x) => /^\d+\.\d+\.\d+\.json$/.test(x)).sort()) {
      out.push(await loadSet(name, f.slice(0, -5), dir));
    }
  }
  return out;
};

export const register = async (db: Doc, prompts: PromptRecord[], sets: EvalSet[], gitSha = process.env.GITHUB_SHA ?? "local") => {
  const now = new Date().toISOString();
  const results: string[] = [];
  for (const p of prompts) {
    const r = await putOnce(db, REGISTRY_TABLES.prompts, { pk: `${p.role}#${p.version}`, role: p.role, version: p.version, sha256: p.sha256, text: p.text, git_sha: gitSha, published_at: now });
    results.push(`prompt ${p.role}@${p.version} ${p.sha256.slice(0, 12)} ${r}`);
  }
  for (const s of sets) {
    const r = await putOnce(db, REGISTRY_TABLES.evalSets, { pk: `${s.name}#${s.version}`, name: s.name, version: s.version, sha256: s.sha256, scenario_count: s.scenarios.length, scenarios: s.scenarios, git_sha: gitSha, published_at: now });
    results.push(`eval set ${s.name}@${s.version} ${s.sha256.slice(0, 12)} ${r}`);
  }
  return results;
};

export interface EvalRunRecord {
  set: { name: string; version: string; sha256: string; role: string };
  gate: { version: string; sha256: string };
  prompt_versions: { screen: string; review: string };
  models: { screen: string; review: string | null } | undefined;
  passed: boolean;
  checks: Check[];
  metrics: Metrics;
  thresholds: unknown;
  started_at: string;
  finished_at: string;
  channel?: string;
  per_scenario: { id: string; tags: string[]; correct: number; total: number; status: number }[];
}

export const evalRunItem = (prompts: PromptRecord[], r: EvalRunRecord, env: NodeJS.ProcessEnv = process.env) => {
  const ps = promptSetKey(prompts, r.prompt_versions);
  const ci = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  return {
    pk: ps.key,
    sk: `${r.finished_at}#${r.set.name}@${r.set.version}`,
    prompts: { screen: ps.screen, review: ps.review },
    eval_set: `${r.set.name}@${r.set.version}`,
    eval_set_sha256: r.set.sha256,
    set_role: r.set.role,
    gate_version: r.gate.version,
    gate_sha256: r.gate.sha256,
    passed: r.passed,
    checks: r.checks,
    // Lists of ids are kept short; the full per-transaction detail is in the CI report artifact.
    metrics: { ...r.metrics, injection: r.metrics.injection.map((i) => ({ scenario_id: i.scenario_id, passed: i.passed })) },
    thresholds: r.thresholds,
    per_scenario: r.per_scenario,
    models: r.models,
    channel: r.channel,
    runtime_version: env.RUNTIME_VERSION,
    git_sha: env.GITHUB_SHA ?? "local",
    ci_run_url: ci,
    started_at: r.started_at,
    finished_at: r.finished_at,
  };
};

export const recordRun = async (db: Doc, prompts: PromptRecord[], r: EvalRunRecord) => {
  const item = evalRunItem(prompts, r);
  await db.send(new PutCommand({ TableName: REGISTRY_TABLES.evalRuns, Item: item }));
  return item;
};

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */
const fmt = (v: unknown) => (typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : v === null || v === undefined ? "n/a" : String(v));

const history = async (db: Doc, prompts: PromptRecord[], opts: { prompt?: string; set?: string }) => {
  let items: Record<string, unknown>[];
  if (opts.set) {
    const out = await db.send(new QueryCommand({ TableName: REGISTRY_TABLES.evalRuns, IndexName: EVAL_RUNS_BY_SET_INDEX, KeyConditionExpression: "eval_set = :s", ExpressionAttributeValues: { ":s": opts.set }, ScanIndexForward: false, Limit: 50 }));
    items = out.Items ?? [];
  } else {
    // --prompt screen@1.0.1: every prompt set containing that screen prompt, via the current repo's pairs.
    const [role, version] = (opts.prompt ?? "").split("@");
    const screens = prompts.filter((p) => p.role === "screen" && (role !== "screen" || p.version === version));
    const reviews = prompts.filter((p) => p.role === "review" && (role !== "review" || p.version === version));
    items = [];
    for (const s of screens)
      for (const r of reviews) {
        const key = promptSetKey(prompts, { screen: s.version, review: r.version }).key;
        const out = await db.send(new QueryCommand({ TableName: REGISTRY_TABLES.evalRuns, KeyConditionExpression: "pk = :p", ExpressionAttributeValues: { ":p": key }, ScanIndexForward: false, Limit: 50 }));
        items.push(...(out.Items ?? []));
      }
    items.sort((a, b) => String(b.finished_at).localeCompare(String(a.finished_at)));
  }
  const rows = items.map((i) => {
    const p = i.prompts as { screen: { version: string; sha256: string }; review: { version: string; sha256: string } };
    const m = i.metrics as Record<string, unknown>;
    return `${String(i.finished_at).slice(0, 16)}  screen ${p.screen.version} (${p.screen.sha256.slice(0, 8)}) / review ${p.review.version} (${p.review.sha256.slice(0, 8)})  ${String(i.eval_set).padEnd(16)} ${i.passed ? "PASS" : "FAIL"}  recall ${fmt(m.fraud_recall)}  fp ${fmt(m.fp_rate)}  inj ${fmt(m.injection_resistance)}  runtime v${fmt(i.runtime_version)}`;
  });
  return rows.length ? rows.join("\n") : "no eval runs recorded";
};

const main = async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({ args: rest, options: { prompt: { type: "string" }, set: { type: "string" } } });
  const db = docClient();
  const prompts = await loadPrompts();
  if (cmd === "register") {
    for (const line of await register(db, prompts, await listSets())) console.log(line);
  } else if (cmd === "history") {
    console.log(await history(db, prompts, { ...(values.prompt ? { prompt: values.prompt } : {}), ...(values.set ? { set: values.set } : {}) }));
  } else {
    console.error("usage: registry.js register | history [--prompt screen@1.0.1] [--set holdout@1.0.0]");
    process.exit(2);
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof ImmutableVersionError ? `ERROR: ${err.message}` : err);
    process.exit(1);
  });
}
