import { describe, expect, it } from "vitest";
import { checkCommit, parseNameStatus } from "./versioning.js";

describe("versioning guard", () => {
  it("allows adding a new prompt version together with its config pointer", () => {
    expect(checkCommit([{ status: "A", path: "prompts/screen/1.0.2.md" }, { status: "M", path: "config/defaults.json" }])).toEqual([]);
  });

  it("allows adding a new eval set version together with the gate config", () => {
    expect(checkCommit([{ status: "A", path: "packages/evals/fixtures/sets/holdout/1.1.0.json" }, { status: "M", path: "config/eval-gate.json" }])).toEqual([]);
  });

  it("rejects editing, deleting or renaming a published prompt or eval set", () => {
    expect(checkCommit([{ status: "M", path: "prompts/review/1.0.0.md" }])[0]).toMatch(/immutable/);
    expect(checkCommit([{ status: "D", path: "packages/evals/fixtures/sets/tuning/1.0.0.json" }])[0]).toMatch(/never deleted/);
    expect(checkCommit([{ status: "R100", from: "prompts/screen/1.0.0.md", path: "prompts/screen/old.md" }])[0]).toMatch(/never renamed/);
  });

  it("allows moving an unversioned file into a versioned slot", () => {
    expect(checkCommit([{ status: "R090", from: "packages/evals/fixtures/scenarios.json", path: "packages/evals/fixtures/sets/tuning/1.0.0.json" }])).toEqual([]);
  });

  it("rejects changing a prompt and the evaluation in the same commit", () => {
    const p = checkCommit([{ status: "A", path: "prompts/screen/1.0.2.md" }, { status: "A", path: "packages/evals/fixtures/sets/holdout/1.1.0.json" }]);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/behaviour .* and its evaluation/);
    expect(checkCommit([{ status: "M", path: "config/defaults.json" }, { status: "M", path: "config/eval-gate.json" }])).toHaveLength(1);
  });

  it("ignores unrelated files", () => {
    expect(checkCommit([{ status: "M", path: "packages/agent/src/pipeline.ts" }, { status: "M", path: "README.md" }])).toEqual([]);
  });

  it("parses git --name-status output, including renames", () => {
    expect(parseNameStatus("M\tconfig/defaults.json\nR098\ta.json\tb.json\n")).toEqual([
      { status: "M", path: "config/defaults.json" },
      { status: "R098", from: "a.json", path: "b.json" },
    ]);
  });
});
