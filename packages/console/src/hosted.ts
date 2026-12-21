/**
 * Hosted mode: the console is served from S3/CloudFront next to a deploy-time config.json.
 * The user signs in through Cognito managed login (authorization code + PKCE, public client: no secret),
 * and the browser calls the API directly with the user's access token. The API derives the tenant
 * from the token's `tenant-<id>` group; the browser only displays it.
 *
 * Tokens live in sessionStorage (this tab only, gone when it closes). No refresh token is kept: when the
 * access token expires the user goes through managed login again (its session cookie usually makes that
 * a single redirect).
 */
import { z } from "zod";

export const HostedConfigSchema = z.object({
  mode: z.literal("hosted"),
  region: z.string().min(1),
  apiUrl: z.url(),
  cognitoDomain: z.url(),
  clientId: z.string().min(1),
  scopes: z.array(z.string().min(1)).min(1),
});
export type HostedConfig = z.infer<typeof HostedConfigSchema>;

export interface Session {
  accessToken: string;
  expiresAt: number; // epoch ms
  username: string;
  /** Exactly one tenant from the token's tenant groups, or null with `tenantError` set. */
  tenant: string | null;
  tenantError?: string;
}

const PKCE_KEY = "rm.pkce";
const SESSION_KEY = "rm.session";
export const TENANT_GROUP_PREFIX = "tenant-"; // mirrors contracts TENANT_GROUP_PREFIX (no node imports here)

/** config.json present and valid -> hosted mode. Locally, Vite answers /config.json with index.html -> local mode. */
export const loadHostedConfig = async (): Promise<HostedConfig | null> => {
  try {
    const res = await fetch("/config.json", { cache: "no-store" });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return null;
    const parsed = HostedConfigSchema.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const random = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const redirectUri = () => `${window.location.origin}/`;

/** Payload of a JWT, for display only: the API Gateway authorizer is what verifies the token. */
export const jwtPayload = (jwt: string): Record<string, unknown> => {
  const part = jwt.split(".")[1];
  if (!part) throw new Error("malformed token");
  const bin = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))) as Record<string, unknown>;
};

const groupsOf = (claim: unknown): string[] =>
  Array.isArray(claim) ? claim.filter((g): g is string => typeof g === "string") : typeof claim === "string" ? claim.split(/[\s,]+/) : [];

export const sessionFromToken = (accessToken: string, expiresInSec: number, now = Date.now()): Session => {
  const p = jwtPayload(accessToken);
  const tenants = [
    ...new Set(groupsOf(p["cognito:groups"]).filter((g) => g.startsWith(TENANT_GROUP_PREFIX)).map((g) => g.slice(TENANT_GROUP_PREFIX.length))),
  ];
  const expFromToken = typeof p.exp === "number" ? p.exp * 1000 : Infinity;
  return {
    accessToken,
    expiresAt: Math.min(now + expiresInSec * 1000, expFromToken),
    username: typeof p.username === "string" ? p.username : "user",
    tenant: tenants.length === 1 ? tenants[0]! : null,
    tenantError:
      tenants.length === 1 ? undefined : tenants.length === 0 ? "your user is not assigned to a tenant" : "your user is assigned to more than one tenant",
  };
};

export const currentSession = (now = Date.now()): Session | null => {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null") as Session | null;
    return s && s.expiresAt - 60_000 > now ? s : null;
  } catch {
    return null;
  }
};

/** Redirect to Cognito managed login (authorization code + PKCE S256). */
export const signIn = async (cfg: HostedConfig) => {
  const verifier = random(32);
  const state = random(16);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state }));
  const q = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: redirectUri(),
    scope: cfg.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  window.location.assign(`${cfg.cognitoDomain}/oauth2/authorize?${q}`);
};

export const signOut = (cfg: HostedConfig) => {
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(PKCE_KEY);
  const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: redirectUri() });
  window.location.assign(`${cfg.cognitoDomain}/logout?${q}`);
};

/**
 * On return from managed login (?code=&state=): check state, exchange the code with the PKCE verifier,
 * store the session and clean the URL. Returns null when the URL is not a callback.
 */
export const completeSignIn = async (cfg: HostedConfig): Promise<Session | null> => {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  if (!code && !error) return null;
  window.history.replaceState(null, "", url.pathname); // never keep the code in the address bar / history
  const pkce = JSON.parse(sessionStorage.getItem(PKCE_KEY) ?? "null") as { verifier: string; state: string } | null;
  sessionStorage.removeItem(PKCE_KEY);
  if (error) throw new Error(`sign-in failed: ${url.searchParams.get("error_description") ?? error}`);
  if (!pkce || pkce.state !== url.searchParams.get("state")) throw new Error("sign-in failed: state mismatch, please try again");

  const res = await fetch(`${cfg.cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: cfg.clientId,
      code: code!,
      redirect_uri: redirectUri(),
      code_verifier: pkce.verifier,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !body.access_token) throw new Error(`sign-in failed: ${body.error ?? `token endpoint returned ${res.status}`}`);
  const session = sessionFromToken(body.access_token, body.expires_in ?? 3600);
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  return session;
};
