import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AnalyzeResponseSchema } from "@risk-monitor/contracts";
import { INFRA_ROOT } from "../lib/config.js";

const PORT = 18000 + Math.floor(Math.random() * 1000);
let proc: ChildProcess;

beforeAll(async () => {
  proc = spawn(process.execPath, [path.join(INFRA_ROOT, "skeleton", "server.mjs")], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/ping`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("skeleton did not start");
});
afterAll(() => {
  proc?.kill();
});

describe("walking-skeleton agent image", () => {
  it("GET /ping is Healthy", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/ping`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("Healthy");
  });

  it("POST /invocations returns a contract-valid AnalyzeResponse", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/invocations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run_id: "run_test_123456",
        tenant: { tenant_id: "acme-bank" },
        transactions: [{ transaction_id: "t1", customer_id: "c1" }],
      }),
    });
    expect(res.status).toBe(200);
    const body = AnalyzeResponseSchema.parse(await res.json());
    expect(body.tenant_id).toBe("acme-bank");
    expect(body.findings).toHaveLength(1);
  });
});
