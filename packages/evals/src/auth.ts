/** Bearer tokens per tenant: static (local) or Cognito client credentials (AWS). */
export interface TokenProvider {
  token(tenant: string): Promise<string>;
}

export class StaticTokens implements TokenProvider {
  constructor(private readonly tokens: Record<string, string>) {}
  async token(tenant: string) {
    const t = this.tokens[tenant];
    if (!t) throw new Error(`no --token for tenant ${tenant}`);
    return t;
  }
}

export interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}

/** OAuth2 client-credentials grant against the Cognito /oauth2/token endpoint, cached until near expiry. */
export class ClientCredentialsTokens implements TokenProvider {
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();
  constructor(
    private readonly tokenUrl: string,
    private readonly clients: Record<string, ClientCredentials>,
    private readonly scope = "risk-monitor/analyze",
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  async token(tenant: string) {
    const hit = this.cache.get(tenant);
    if (hit && hit.expiresAt > this.clock()) return hit.token;
    const c = this.clients[tenant];
    if (!c) throw new Error(`no --client for tenant ${tenant}`);
    const res = await this.fetchImpl(this.tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: this.scope }).toString(),
    });
    if (!res.ok) throw new Error(`token endpoint returned ${res.status} for ${tenant}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error(`token endpoint returned no access_token for ${tenant}`);
    this.cache.set(tenant, {
      token: body.access_token,
      expiresAt: this.clock() + Math.max(0, (body.expires_in ?? 3600) - 60) * 1000,
    });
    return body.access_token;
  }
}

/** `acme-bank=<value>` → ["acme-bank", "<value>"] */
export const splitPair = (s: string): [string, string] => {
  const i = s.indexOf("=");
  if (i <= 0) throw new Error(`expected <tenant>=<value>, got "${s}"`);
  return [s.slice(0, i), s.slice(i + 1)];
};

/**
 * `acme-bank=<client_id>:<secret>`; if the secret part is empty, it is read from
 * EVAL_CLIENT_SECRET_<TENANT> (e.g. EVAL_CLIENT_SECRET_ACME_BANK) to keep it out of the process list.
 */
export const parseClient = (s: string, env: Record<string, string | undefined> = process.env): [string, ClientCredentials] => {
  const [tenant, rest] = splitPair(s);
  const i = rest.indexOf(":");
  const clientId = i < 0 ? rest : rest.slice(0, i);
  let clientSecret = i < 0 ? "" : rest.slice(i + 1);
  if (!clientSecret) clientSecret = env[`EVAL_CLIENT_SECRET_${tenant.toUpperCase().replace(/-/g, "_")}`] ?? "";
  if (!clientId || !clientSecret) throw new Error(`missing client id or secret for ${tenant}`);
  return [tenant, { clientId, clientSecret }];
};
