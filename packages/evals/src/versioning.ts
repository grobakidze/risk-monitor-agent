/**
 * CI guard for versioned behaviour. For each commit in a push or pull request:
 *   1. Published versions are immutable: a prompt (prompts/<role>/<x.y.z>.md) or eval set
 *      (packages/evals/fixtures/sets/<name>/<x.y.z>.json) may be added, never modified, deleted or renamed away.
 *   2. No moving the goalposts: one commit may not change what the agent does (prompts, model/prompt
 *      config) and how it is judged (eval sets, gate config) at the same time.
 *
 *   node dist/versioning.js <base-sha> <head-sha>
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export interface Change {
  status: string; // git --name-status letter: A, M, D, R, C, T
  path: string;
  from?: string; // for renames/copies
}

const PROMPT_FILE = /^prompts\/[a-z0-9-]+\/\d+\.\d+\.\d+\.md$/;
const SET_FILE = /^packages\/evals\/fixtures\/sets\/[a-z0-9-]+\/\d+\.\d+\.\d+\.json$/;
const BEHAVIOUR = [/^prompts\//, /^config\/defaults\.json$/];
const JUDGEMENT = [/^packages\/evals\/fixtures\//, /^config\/eval-gate\.json$/];

const isVersioned = (p: string) => PROMPT_FILE.test(p) || SET_FILE.test(p);

export const checkCommit = (changes: Change[]): string[] => {
  const problems: string[] = [];
  for (const c of changes) {
    const kind = c.status[0];
    if ((kind === "M" || kind === "T") && isVersioned(c.path)) problems.push(`${c.path}: published versions are immutable; add a new version instead`);
    if (kind === "D" && isVersioned(c.path)) problems.push(`${c.path}: published versions are never deleted (needed for rollback and audit)`);
    if (kind === "R" && c.from && isVersioned(c.from)) problems.push(`${c.from}: published versions are never renamed`);
  }
  const touched = changes.flatMap((c) => [c.path, ...(c.from ? [c.from] : [])]);
  const behaviour = touched.filter((p) => BEHAVIOUR.some((r) => r.test(p)));
  const judgement = touched.filter((p) => JUDGEMENT.some((r) => r.test(p)));
  if (behaviour.length && judgement.length) {
    problems.push(
      `changes both the agent's behaviour (${behaviour.join(", ")}) and its evaluation (${judgement.join(", ")}) in one commit. ` +
        "Land the evaluation change first, on its own, so the prompt change is measured against an unchanged bar.",
    );
  }
  return problems;
};

export const parseNameStatus = (out: string): Change[] =>
  out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status = "", a = "", b] = line.split("\t");
      return b ? { status, path: b, from: a } : { status, path: a };
    });

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });

const main = () => {
  const [base, head = "HEAD"] = process.argv.slice(2);
  if (!base || /^0+$/.test(base)) {
    console.log("versioning: no base commit (new branch); nothing to compare");
    return;
  }
  const commits = git("rev-list", "--reverse", `${base}..${head}`).split("\n").filter(Boolean);
  let failed = false;
  for (const sha of commits) {
    const changes = parseNameStatus(git("diff-tree", "--no-commit-id", "--name-status", "-r", "-M", `${sha}^`, sha));
    const problems = checkCommit(changes);
    const subject = git("log", "-1", "--format=%s", sha).trim();
    if (problems.length) {
      failed = true;
      console.error(`✗ ${sha.slice(0, 8)} ${subject}`);
      for (const p of problems) console.error(`    - ${p}`);
    } else {
      console.log(`✓ ${sha.slice(0, 8)} ${subject}`);
    }
  }
  if (failed) process.exit(1);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
