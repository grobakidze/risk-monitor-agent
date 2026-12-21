// Walking-skeleton agent for AgentCore Runtime: proves image build, deploy, IAM invoke and endpoints.
// Contract: GET /ping -> {"status":"Healthy"}; POST /invocations -> AnalyzeResponse-shaped JSON.
// No dependencies; Node 22 built-ins only.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT ?? 8080);
const VERSION = "skeleton";

const send = (res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 1_000_000) { reject(new Error("payload too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const analyze = (input) => {
  const started = Date.now();
  const txns = Array.isArray(input?.transactions) ? input.transactions : [];
  const findings = txns.map((t) => ({
    transaction_id: String(t?.transaction_id ?? "unknown"),
    customer_id: String(t?.customer_id ?? "unknown"),
    risk_level: "none",
    decided_by: "signals_only",
    review_status: "disabled",
    reasons: ["walking skeleton: no analysis performed"],
    signals: [],
    blocked_input: false,
  }));
  return {
    run_id: String(input?.run_id ?? `run_skeleton_${randomUUID()}`),
    tenant_id: String(input?.tenant?.tenant_id ?? "unknown"),
    prompt_version: { screen: VERSION, review: VERSION },
    models: { screen: VERSION, review: null },
    degraded: true,
    summary: {
      total: findings.length,
      flagged: 0,
      audited: 0,
      screener_misses: 0,
      review_incomplete: 0,
      highest_risk: "none",
      narrative: `Walking skeleton received ${findings.length} transaction(s). No LLM was called.`,
    },
    findings,
    notification: { attempted: false, event_published: false, event_ids: [] },
    timings_ms: { total: Date.now() - started, screen: 0, review: 0 },
  };
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/ping") {
      return send(res, 200, { status: "Healthy", time_of_last_update: Math.floor(Date.now() / 1000) });
    }
    if (req.method === "POST" && url.pathname === "/invocations") {
      const raw = await readBody(req);
      let input = {};
      try { input = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: { code: "validation_error", message: "body must be JSON" } }); }
      console.log(JSON.stringify({ msg: "invocation", run_id: input?.run_id, n: input?.transactions?.length ?? 0 }));
      return send(res, 200, analyze(input));
    }
    return send(res, 404, { error: { code: "validation_error", message: "not found" } });
  } catch (err) {
    console.error(err);
    return send(res, 500, { error: { code: "internal", message: "skeleton error" } });
  }
}).listen(PORT, "0.0.0.0", () => console.log(`skeleton agent listening on ${PORT}`));
