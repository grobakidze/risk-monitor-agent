import { describe, expect, it } from "vitest";
import { tenantGroupName } from "@risk-monitor/contracts";
import { parseCsvSet, parseGroups, resolveCaller, tenantGroups } from "./caller.js";

const CONSOLE = new Set(["console-client"]);

describe("parseGroups", () => {
  it.each([
    [undefined, []],
    [null, []],
    ["", []],
    [42, []],
    [["tenant-acme-bank", "admins"], ["tenant-acme-bank", "admins"]],
    [["tenant-acme-bank", 7, ""], ["tenant-acme-bank"]],
    ["tenant-acme-bank", ["tenant-acme-bank"]],
    // API Gateway REST authorizer flattenings
    ["[tenant-acme-bank admins]", ["tenant-acme-bank", "admins"]],
    ["tenant-acme-bank,admins", ["tenant-acme-bank", "admins"]],
    ['["tenant-acme-bank","admins"]', ["tenant-acme-bank", "admins"]],
    ["[tenant-acme-bank]", ["tenant-acme-bank"]],
  ])("%j -> %j", (raw, expected) => {
    expect(parseGroups(raw)).toEqual(expected);
  });
});

describe("tenantGroups", () => {
  it("keeps only well-formed tenant-<id> groups, deduplicated", () => {
    expect(tenantGroups(["admins", "tenant-acme-bank", "tenant-acme-bank", "tenant-", "tenant-UPPER", "tenantacme"])).toEqual([
      "acme-bank",
    ]);
  });
  it("matches the contracts helper", () => {
    expect(tenantGroups([tenantGroupName("globex-pay")])).toEqual(["globex-pay"]);
  });
});

describe("parseCsvSet", () => {
  it("splits, trims and drops empties", () => {
    expect([...parseCsvSet(" a, b ,,c ")]).toEqual(["a", "b", "c"]);
    expect(parseCsvSet(undefined).size).toBe(0);
  });
});

describe("resolveCaller", () => {
  it("401 without a client_id claim", () => {
    for (const claims of [undefined, {}, { client_id: "" }, { client_id: 5 }]) {
      expect(resolveCaller(claims as Record<string, unknown> | undefined, CONSOLE)).toMatchObject({ ok: false, status: 401 });
    }
  });

  it("machine clients map by client_id; groups are ignored", () => {
    expect(resolveCaller({ client_id: "client-acme" }, CONSOLE)).toEqual({
      ok: true,
      caller: { kind: "client", clientId: "client-acme" },
    });
    // Even a (hypothetical) groups claim on a machine token cannot switch the tenant.
    expect(resolveCaller({ client_id: "client-acme", "cognito:groups": ["tenant-globex-pay"] }, CONSOLE)).toEqual({
      ok: true,
      caller: { kind: "client", clientId: "client-acme" },
    });
  });

  it("console users map by their single tenant group", () => {
    expect(resolveCaller({ client_id: "console-client", "cognito:groups": ["tenant-globex-pay", "readers"] }, CONSOLE)).toEqual({
      ok: true,
      caller: { kind: "user", clientId: "console-client", tenantId: "globex-pay" },
    });
    expect(resolveCaller({ client_id: "console-client", "cognito:groups": "[tenant-acme-bank]" }, CONSOLE)).toMatchObject({
      ok: true,
      caller: { tenantId: "acme-bank" },
    });
  });

  it("403 for a console user with no tenant group", () => {
    for (const groups of [undefined, [], ["admins"], "", "[]", ["tenant-BAD!"]]) {
      expect(resolveCaller({ client_id: "console-client", "cognito:groups": groups }, CONSOLE)).toMatchObject({
        ok: false,
        status: 403,
        code: "forbidden",
        message: "user is not assigned to a tenant",
      });
    }
  });

  it("403 for a console user in several tenant groups", () => {
    expect(
      resolveCaller({ client_id: "console-client", "cognito:groups": ["tenant-acme-bank", "tenant-globex-pay"] }, CONSOLE),
    ).toMatchObject({ ok: false, status: 403, message: "user is assigned to more than one tenant" });
    expect(resolveCaller({ client_id: "console-client", "cognito:groups": "tenant-acme-bank,tenant-globex-pay" }, CONSOLE)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("a console token is never mapped by client_id", () => {
    // Without groups it is rejected, even if some tenant profile listed the console client id.
    expect(resolveCaller({ client_id: "console-client" }, CONSOLE)).toMatchObject({ ok: false, status: 403 });
  });

  it("with no console clients configured, every token is a machine token", () => {
    expect(resolveCaller({ client_id: "console-client", "cognito:groups": ["tenant-acme-bank"] }, new Set())).toEqual({
      ok: true,
      caller: { kind: "client", clientId: "console-client" },
    });
  });
});
