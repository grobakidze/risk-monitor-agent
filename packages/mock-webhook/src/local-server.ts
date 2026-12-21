/** Local mock receiver (compose): in-memory store on PORTS.mockWebhook. */
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { PORTS } from "@risk-monitor/contracts";
import { handleWebhookRequest } from "./core.js";
import { MemoryReceiverStore, type ReceiverStore } from "./store.js";

const MAX_BODY = 512 * 1024;

export const createMockWebhookServer = (store: ReceiverStore = new MemoryReceiverStore(), log?: (l: string) => void): Server =>
  createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", async () => {
      try {
        if (size > MAX_BODY) {
          res.writeHead(413, { "content-type": "application/json" }).end('{"error":"payload too large"}');
          return;
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : v;
        const r = await handleWebhookRequest(
          { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers, body: Buffer.concat(chunks).toString("utf8") },
          store,
          log,
        );
        res.writeHead(r.statusCode, r.headers).end(r.body);
      } catch (err) {
        console.error(err);
        res.writeHead(500, { "content-type": "application/json" }).end('{"error":"internal"}');
      }
    });
  });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || PORTS.mockWebhook;
  createMockWebhookServer().listen(port, () => console.log(`[mock-webhook] listening on :${port}`));
}
