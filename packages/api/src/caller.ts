/**
 * Who is calling, from verified Cognito access-token claims (never from the request body).
 *
 *   machine client (client-credentials, one per tenant): tenant = profile whose client_ids has client_id
 *   console client (code + PKCE, a human user):          tenant = the user's single `tenant-<id>` group
 *
 * A console token is never mapped by client_id (the console client is shared by all tenants), and a
 * machine token's groups are ignored (client-credentials tokens have none anyway).
 */
import { TENANT_GROUP_PREFIX, TenantProfileSchema } from "@risk-monitor/contracts";
import type { ErrorCode } from "./errors.js";

export type Caller =
  | { kind: "client"; clientId: string }
  | { kind: "user"; clientId: string; tenantId: string };

export type CallerResult =
  | { ok: true; caller: Caller }
  | { ok: false; status: 401 | 403; code: Extract<ErrorCode, "unauthorized" | "forbidden">; message: string };

const TENANT_ID = TenantProfileSchema.shape.tenant_id;

/**
 * `cognito:groups` as an array. Verified JWT payloads carry a JSON array; the API Gateway REST Cognito
 * authorizer flattens claims to strings, seen as "[a b]", "a,b" or a JSON array string. Group names
 * cannot contain whitespace, so splitting on whitespace and commas is safe for the names we create.
 */
export const parseGroups = (raw: unknown): string[] => {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.filter((g): g is string => typeof g === "string" && g.length > 0);
  if (typeof raw !== "string") return [];
  const s = raw.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed)) return parseGroups(parsed);
    } catch {
      /* "[a b]" form: fall through */
    }
  }
  return s
    .replace(/^\[|\]$/g, "")
    .split(/[\s,]+/)
    .filter(Boolean);
};

/** Tenant ids named by `tenant-<id>` groups (other groups are ignored; malformed tenant ids are dropped). */
export const tenantGroups = (groups: string[]): string[] => [
  ...new Set(
    groups
      .filter((g) => g.startsWith(TENANT_GROUP_PREFIX))
      .map((g) => g.slice(TENANT_GROUP_PREFIX.length))
      .filter((id) => TENANT_ID.safeParse(id).success),
  ),
];

export const parseCsvSet = (raw: string | undefined): Set<string> =>
  new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

export const resolveCaller = (
  claims: Record<string, unknown> | undefined,
  consoleClientIds: ReadonlySet<string>,
): CallerResult => {
  const clientId = claims?.client_id;
  if (typeof clientId !== "string" || clientId.length === 0) {
    return { ok: false, status: 401, code: "unauthorized", message: "missing client_id claim" };
  }
  if (!consoleClientIds.has(clientId)) return { ok: true, caller: { kind: "client", clientId } };

  const tenants = tenantGroups(parseGroups(claims?.["cognito:groups"]));
  if (tenants.length === 0) {
    return { ok: false, status: 403, code: "forbidden", message: "user is not assigned to a tenant" };
  }
  if (tenants.length > 1) {
    return { ok: false, status: 403, code: "forbidden", message: "user is assigned to more than one tenant" };
  }
  return { ok: true, caller: { kind: "user", clientId, tenantId: tenants[0]! } };
};
