import { randomUUID } from "node:crypto";

/** Lambda bodies may arrive base64 encoded. */
export const decodeBody = (body: string | null | undefined, isBase64Encoded: boolean | undefined) =>
  body == null ? "" : isBase64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;

/** Case-insensitive header lookup. */
export const header = (headers: Record<string, string | undefined> | null | undefined, name: string) => {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return undefined;
};

export const bearerToken = (authorization: string | undefined) => {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
  return m?.[1];
};

export const newRequestId = () => `req_${randomUUID()}`;
