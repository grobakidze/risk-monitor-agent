/**
 * MCP server exposing `get_customer_history` over streamable HTTP at /mcp.
 * Uses the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), which replaces v1's `@modelcontextprotocol/sdk`
 * and matches the `@modelcontextprotocol/client` v2 that Strands peer-depends on.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer, createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CustomerHistoryInputSchema,
  CustomerHistoryOutputSchema,
  HISTORY_TOOL_NAME,
  PORTS,
  type CustomerHistoryInput,
  type CustomerHistoryOutput,
} from "@risk-monitor/contracts";
import { computeProfile } from "./profile.js";
import type { HistoryRepository } from "./repo.js";

export const MCP_PATH = "/mcp";

/**
 * Contract input plus an optional, backward-compatible `exclude_transaction_ids`: the agent passes the current
 * batch's ids so re-analysed transactions (e.g. repeated eval runs) never count as their own history.
 * [Request to lead] fold this optional field into CustomerHistoryInputSchema.
 */
export const HistoryToolServerInputSchema = CustomerHistoryInputSchema.extend({
  exclude_transaction_ids: z.array(z.string()).max(100).optional(),
});
export type HistoryToolServerInput = z.infer<typeof HistoryToolServerInputSchema>;

export interface HistoryServiceOptions {
  repo: HistoryRepository;
  /** Clock override for tests. */
  now?: () => Date;
}

/** Pure service function behind the MCP tool (also unit-testable without MCP). */
export const getCustomerHistory = async (
  input: CustomerHistoryInput & { exclude_transaction_ids?: string[] | undefined },
  { repo, now = () => new Date() }: HistoryServiceOptions,
): Promise<CustomerHistoryOutput> => {
  const to = now();
  const from = new Date(to.getTime() - input.lookback_days * 86_400_000);
  const ids = [...new Set(input.customer_ids)];
  const exclude = new Set(input.exclude_transaction_ids ?? []);
  const customers = await Promise.all(
    ids.map(async (id) =>
      computeProfile(
        id,
        (await repo.listForCustomer(input.tenant_id, id, from.toISOString(), to.toISOString())).filter(
          (r) => !exclude.has(r.transaction_id),
        ),
      ),
    ),
  );
  return { customers };
};

export const createHistoryMcpServer = (opts: HistoryServiceOptions): McpServer => {
  const server = new McpServer({ name: "risk-monitor-mcp-history", version: "1.0.0" });
  server.registerTool(
    HISTORY_TOOL_NAME,
    {
      title: "Customer history",
      description:
        "Returns a spending profile (median, p95, known merchants, usual UTC hours, first seen) per customer for one tenant.",
      inputSchema: HistoryToolServerInputSchema,
      outputSchema: CustomerHistoryOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const output = await getCustomerHistory(args, opts);
      return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output };
    },
  );
  return server;
};

/** Minimal node:http <-> fetch bridge, so we don't pull in a framework adapter. */
const toWebRequest = async (req: IncomingMessage, base: string): Promise<Request> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  const method = req.method ?? "GET";
  return new Request(new URL(req.url ?? "/", base), {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
  });
};

const sendWebResponse = async (res: ServerResponse, response: Response) => {
  res.statusCode = response.status;
  response.headers.forEach((v, k) => res.setHeader(k, v));
  if (!response.body) return void res.end();
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
};

export interface StartHistoryServerOptions extends HistoryServiceOptions {
  host?: string;
  port?: number;
}

export interface RunningHistoryServer {
  /** Full MCP endpoint URL, e.g. http://127.0.0.1:8081/mcp */
  url: string;
  port: number;
  close: () => Promise<void>;
}

/** Starts the MCP history server. Used by the bin script and by the agent's embedded mode. */
export const startHistoryServer = async ({
  host = "127.0.0.1",
  port = PORTS.mcpHistory,
  ...service
}: StartHistoryServerOptions): Promise<RunningHistoryServer> => {
  const handler: McpHttpHandler = createMcpHandler(() => createHistoryMcpServer(service), {
    onerror: (e) => console.error(JSON.stringify({ level: "error", msg: "mcp_error", error: e.message })),
  });
  const http: Server = createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end('{"status":"ok"}');
      }
      if (path !== MCP_PATH) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end('{"error":"not found"}');
      }
      const request = await toWebRequest(req, `http://${req.headers.host ?? `${host}:${port}`}`);
      await sendWebResponse(res, await handler.fetch(request));
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => resolve());
  });
  const actualPort = (http.address() as AddressInfo).port;
  return {
    url: `http://${host}:${actualPort}${MCP_PATH}`,
    port: actualPort,
    close: async () => {
      await handler.close().catch(() => undefined);
      http.closeAllConnections();
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
};
