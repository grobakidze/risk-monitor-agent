import { describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { keys } from "@risk-monitor/contracts";
import { DynamoTenantStore, FileTenantStore } from "./tenants.js";
import { acme, globex } from "../test/fixtures.js";

describe("FileTenantStore", () => {
  it("reads config/tenants.local.json by default", async () => {
    const s = new FileTenantStore();
    expect((await s.findByClientId("local-acme-client"))?.tenant_id).toBe("acme-bank");
    expect((await s.findByClientId("local-globex-client"))?.tenant_id).toBe("globex-pay");
    expect(await s.findByClientId("nobody")).toBeUndefined();
    expect((await s.findByTenantId("globex-pay"))?.client_ids).toEqual(["local-globex-client"]);
    expect(await s.findByTenantId("local-acme-client")).toBeUndefined();
  });
});

describe("DynamoTenantStore", () => {
  it("scans profiles (paginated), caches for the TTL, then refreshes", async () => {
    const mock = mockClient(DynamoDBDocumentClient);
    mock
      .on(ScanCommand)
      .resolvesOnce({ Items: [{ ...keys.tenant(acme.tenant_id), ...acme }], LastEvaluatedKey: { pk: "x" } })
      .resolvesOnce({ Items: [{ ...keys.tenant(globex.tenant_id), ...globex }, { pk: "TENANT#bad", sk: "PROFILE" }] })
      .resolves({ Items: [] });
    let now = 0;
    const store = new DynamoTenantStore(DynamoDBDocumentClient.from(new DynamoDBClient({ region: "eu-west-2" })), "tenants", 60_000, () => now);

    expect((await store.findByClientId("client-globex"))?.tenant_id).toBe("globex-pay");
    expect((await store.findByClientId("client-acme"))?.tenant_id).toBe("acme-bank");
    expect(mock.commandCalls(ScanCommand)).toHaveLength(2); // two pages, one load
    expect(mock.commandCalls(ScanCommand)[0]!.args[0].input).toMatchObject({ TableName: "tenants" });
    // Lookup by tenant id (console users) shares the same cached load.
    expect((await store.findByTenantId("globex-pay"))?.client_ids).toEqual(["client-globex"]);
    expect(await store.findByTenantId("client-globex")).toBeUndefined();
    expect(mock.commandCalls(ScanCommand)).toHaveLength(2);

    now = 61_000; // cache expired; the table is now empty
    expect(await store.findByClientId("client-acme")).toBeUndefined();
    expect(mock.commandCalls(ScanCommand)).toHaveLength(3);
    mock.restore();
  });
});
