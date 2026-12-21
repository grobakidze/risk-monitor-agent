import { expect, test } from "@playwright/test";

// The local proxy holds real credentials: another site open in the same browser must not be able to drive it.
test.describe("console proxy rejects cross-site use", () => {
  const analyze = "/api/analyze?target=local&tenant=acme-bank";

  test("a request the browser marks cross-site gets 403", async ({ request }) => {
    const res = await request.post(analyze, { headers: { "sec-fetch-site": "cross-site", "content-type": "application/json" }, data: {} });
    expect(res.status()).toBe(403);
  });

  test("a non-JSON POST (what a no-cors form or fetch can send) gets 415", async ({ request }) => {
    const res = await request.post(analyze, { headers: { "content-type": "text/plain" }, data: "{}" });
    expect(res.status()).toBe(415);
  });

  test("same-origin GETs still work", async ({ request }) => {
    const res = await request.get("/api/targets", { headers: { "sec-fetch-site": "same-origin" } });
    expect(res.status()).toBe(200);
  });
});
