import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { loadPrompts } from "./gate.js";
import { evalRunItem, ImmutableVersionError, putOnce, register, REGISTRY_TABLES } from "./registry.js";
import { DEFAULT_SCENARIOS_FILE, loadSetFile } from "./scenarios.js";
import type { Metrics } from "./metrics.js";

const ddb = mockClient(DynamoDBDocumentClient);
const db = DynamoDBDocumentClient.from({} as never);
const conflict = () => new ConditionalCheckFailedException({ message: "exists", $metadata: {} });

describe("registry", () => {
  beforeEach(() => ddb.reset());

  it("putOnce creates new versions with a condition", async () => {
    ddb.on(PutCommand).resolves({});
    expect(await putOnce(db, "t", { pk: "screen#1.0.0", sha256: "aa" })).toBe("created");
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.ConditionExpression).toBe("attribute_not_exists(pk)");
  });

  it("re-publishing identical content is a no-op; different content under a published version fails", async () => {
    ddb.on(PutCommand).rejects(conflict());
    ddb.on(GetCommand).resolves({ Item: { sha256: "aa" } });
    expect(await putOnce(db, "t", { pk: "screen#1.0.0", sha256: "aa" })).toBe("unchanged");
    await expect(putOnce(db, "t", { pk: "screen#1.0.0", sha256: "bb" })).rejects.toBeInstanceOf(ImmutableVersionError);
  });

  it("register publishes every prompt and eval set", async () => {
    ddb.on(PutCommand).resolves({});
    const prompts = await loadPrompts();
    const set = await loadSetFile(DEFAULT_SCENARIOS_FILE);
    const lines = await register(db, prompts, [set], "abc123");
    expect(lines).toHaveLength(prompts.length + 1);
    const tables = ddb.commandCalls(PutCommand).map((c) => c.args[0].input.TableName);
    expect(tables.filter((t) => t === REGISTRY_TABLES.prompts)).toHaveLength(prompts.length);
    expect(tables.filter((t) => t === REGISTRY_TABLES.evalSets)).toHaveLength(1);
  });

  it("eval-run items are keyed by the prompts' hashes and link set, gate, runtime and CI run", async () => {
    const prompts = await loadPrompts();
    const item = evalRunItem(
      prompts,
      {
        set: { name: "holdout", version: "1.0.0", sha256: "f".repeat(64), role: "holdout" },
        gate: { version: "1.0.0", sha256: "e".repeat(64) },
        prompt_versions: { screen: "1.0.1", review: "1.0.1" },
        models: { screen: "amazon.nova-lite-v1:0", review: "amazon.nova-pro-v1:0" },
        passed: true,
        checks: [],
        metrics: { injection: [{ scenario_id: "x", passed: true, reason: "long" }] } as unknown as Metrics,
        thresholds: {},
        started_at: "2026-12-21T20:00:00Z",
        finished_at: "2026-12-21T20:03:00Z",
        channel: "canary",
        per_scenario: [],
      },
      { GITHUB_SHA: "deadbeef", GITHUB_RUN_ID: "42", GITHUB_REPOSITORY: "o/r", RUNTIME_VERSION: "6" },
    );
    expect(item.pk).toMatch(/^PROMPTS#/);
    expect(item.sk).toBe("2026-12-21T20:03:00Z#holdout@1.0.0");
    expect(item.eval_set).toBe("holdout@1.0.0");
    expect(item.prompts.screen.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(item.runtime_version).toBe("6");
    expect(item.ci_run_url).toBe("https://github.com/o/r/actions/runs/42");
    expect(item.metrics.injection).toEqual([{ scenario_id: "x", passed: true }]);
  });
});
