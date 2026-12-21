import {
  AnalyzeRequestSchema,
  AnalyzeResponseSchema,
  ChannelSchema,
  MAX_BATCH,
  newRunId,
  type AgentInvocation,
  type TenantProfile,
} from "@risk-monitor/contracts";
import { AgentError, AgentTimeoutError, JSON_HEADERS, errorResult, type HttpResult } from "./errors.js";
import type { AgentInvoker } from "./invokers.js";
import type { Logger } from "./log.js";
import type { TenantStore } from "./tenants.js";

export const MAX_BODY_BYTES = 256 * 1024;
/** Mirrors config/defaults.json limits.request_budget_ms (a unit test keeps them in sync). */
export const DEFAULT_REQUEST_BUDGET_MS = 25_000;
/** Extra time the adapter waits past the agent deadline (finalize + network) before giving up. */
export const DEADLINE_GRACE_MS = 3_000;

const RATE_LIMIT_CODES = new Set(["ThrottlingException", "ServiceQuotaExceededException"]);

export interface CoreDeps {
  tenants: TenantStore;
  invoker: AgentInvoker;
  logger: Logger;
  requestBudgetMs?: number;
  runId?: () => string;
}

export interface AnalyzeInput {
  /** Authenticated client id (verified upstream). Never taken from the body. */
  clientId: string;
  /**
   * Console users only: the tenant named by the single `tenant-<id>` group in the verified access token
   * (see caller.ts). When set, the tenant is looked up by this id and clientId is NOT used for mapping
   * (the console app client is shared by all tenants). Never taken from the body.
   */
  userTenantId?: string;
  rawBody: string;
  requestId: string;
  now?: number;
  /** Value of CHANNEL_OVERRIDE_HEADER, if sent. Honoured only for tenants with allow_channel_override. */
  requestedChannel?: string;
}

export type AnalyzeHandler = (input: AnalyzeInput) => Promise<HttpResult>;

export const createAnalyzeHandler = (deps: CoreDeps): AnalyzeHandler => {
  const budgetMs = deps.requestBudgetMs ?? DEFAULT_REQUEST_BUDGET_MS;
  const makeRunId = deps.runId ?? newRunId;

  return async ({ clientId, userTenantId, rawBody, requestId, now = Date.now(), requestedChannel }) => {
    const started = Date.now();
    let tenant: TenantProfile | undefined;
    let runId: string | undefined;
    const done = (res: HttpResult, extra: Record<string, unknown> = {}) => {
      deps.logger.log(res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info", "analyze", {
        request_id: requestId,
        tenant_id: tenant?.tenant_id,
        run_id: runId,
        auth: userTenantId === undefined ? "client" : "user",
        status: res.statusCode,
        duration_ms: Date.now() - started,
        ...extra,
      });
      return res;
    };
    const fail = (status: number, code: Parameters<typeof errorResult>[1], msg: string, details?: unknown) =>
      done(errorResult(status, code, msg, requestId, details), { error_code: code });

    try {
      // 1. Size cap (cheap, before anything else).
      if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
        return fail(413, "payload_too_large", `request body exceeds ${MAX_BODY_BYTES} bytes`);
      }

      // 2. Tenant from the authenticated identity only: a machine client's id, or a console user's
      //    tenant group. Resolved before parsing so an unknown caller learns nothing about the payload rules.
      if (userTenantId !== undefined) {
        tenant = await deps.tenants.findByTenantId(userTenantId);
        if (!tenant) return fail(403, "forbidden", "user's tenant group does not match a tenant");
      } else {
        tenant = await deps.tenants.findByClientId(clientId);
        if (!tenant) return fail(403, "forbidden", "client is not mapped to a tenant");
      }

      // 2b. Release ring: server-decided, unless an internal/QA tenant explicitly requests one.
      let channel = tenant.channel;
      if (requestedChannel !== undefined && requestedChannel !== "") {
        const requested = ChannelSchema.safeParse(requestedChannel);
        if (!requested.success) return fail(400, "validation_error", "unknown release channel");
        if (!tenant.allow_channel_override) {
          return fail(403, "forbidden", "this tenant may not choose a release channel");
        }
        channel = requested.data;
      }

      // 3. JSON.
      let json: unknown;
      try {
        json = JSON.parse(rawBody);
      } catch {
        return fail(400, "validation_error", "request body is not valid JSON");
      }

      // 4. Batch cap with a clear error, before full validation.
      const txns = (json as { transactions?: unknown } | null)?.transactions;
      if (Array.isArray(txns) && txns.length > MAX_BATCH) {
        return fail(413, "batch_too_large", `at most ${MAX_BATCH} transactions per request`, {
          max_batch: MAX_BATCH,
          received: txns.length,
        });
      }

      // 5. Schema. Unknown keys (e.g. a body-supplied tenant_id) are stripped by zod.
      const parsed = AnalyzeRequestSchema.safeParse(json);
      if (!parsed.success) {
        // Paths and messages only; never echo input values back.
        const details = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
        return fail(422, "validation_error", "request body failed validation", details);
      }

      // 6. Invocation.
      runId = makeRunId();
      const invocation: AgentInvocation = {
        run_id: runId,
        tenant: {
          tenant_id: tenant.tenant_id,
          channel,
          notify_threshold: tenant.notify_threshold,
          merchant_watchlist: tenant.merchant_watchlist,
        },
        transactions: parsed.data.transactions,
        deadline_epoch_ms: now + budgetMs,
      };

      // 7. Invoke.
      const raw = await deps.invoker.invoke(invocation, budgetMs + DEADLINE_GRACE_MS);

      // 8. Response contract (and a defence-in-depth tenant check).
      const response = AnalyzeResponseSchema.safeParse(raw);
      if (!response.success) {
        throw new AgentError("agent response failed AnalyzeResponseSchema validation");
      }
      if (response.data.tenant_id !== tenant.tenant_id || response.data.run_id !== runId) {
        throw new AgentError("agent response tenant_id/run_id mismatch");
      }
      return done(
        {
          statusCode: 200,
          headers: { ...JSON_HEADERS, "x-request-id": requestId },
          body: JSON.stringify(response.data),
        },
        {
          channel,
          channel_overridden: channel !== tenant.channel,
          txn_count: invocation.transactions.length,
          flagged: response.data.summary.flagged,
          highest_risk: response.data.summary.highest_risk,
          degraded: response.data.degraded,
          prompt_version: response.data.prompt_version,
        },
      );
    } catch (err) {
      // 9. Error mapping.
      if (err instanceof AgentTimeoutError) return fail(504, "timeout", "the agent did not answer in time");
      if (err instanceof AgentError) {
        if (err.upstreamCode && RATE_LIMIT_CODES.has(err.upstreamCode)) {
          return fail(429, "rate_limited", "the agent is throttled, retry later");
        }
        deps.logger.log("warn", "agent_error_detail", { request_id: requestId, detail: err.message });
        return fail(502, "agent_error", "the agent failed to produce a valid result");
      }
      deps.logger.log("error", "internal_error_detail", {
        request_id: requestId,
        detail: (err as Error)?.message,
      });
      return fail(500, "internal", "internal error");
    }
  };
};
