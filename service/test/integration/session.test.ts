import nock from "nock";
import { expect, it } from "vitest";
import {
  buildOurUrl,
  holded,
  mockAllowed,
  mockWebhookList,
  missingId,
  mockWebhookWriteProbe,
  moneiApi,
  readFixture,
  useApiServer,
} from "./apiServer.ts";

const { call, seedConnection, connections, secrets, sessions } = useApiServer();

const holdedKey = "holded-session-key";

async function readSetCookieConnection(response: Response) {
  const setCookie = response.headers.get("set-cookie");
  return setCookie ? sessions.readSessionCookie(setCookie.split(";")[0]) : undefined;
}

it("signs in with a Holded key whose webhook list holds ours", async () => {
  const { connectionId } = await seedConnection({ webhook: { id: "6b1b00000000000000000001", secret: "whsec_a" } });
  const scope = mockWebhookList(holded(holdedKey), [
    { id: "6b1b00000000000000000009", url: "https://other.example.com/hooks" },
    { id: "6b1b00000000000000000001", url: buildOurUrl(connectionId) },
  ]);
  mockWebhookWriteProbe(scope);

  const response = await call("POST", "/api/session", { body: { holdedKey } });

  expect(response.status).toBe(204);
  expect(await readSetCookieConnection(response)).toBe(connectionId);
});

// The session disconnects and recreates the webhook with the stored key, which writes webhooks.
it("refuses a Holded key that lists our webhook but may not write webhooks", async () => {
  const { connectionId } = await seedConnection({ webhook: { id: "6b1b00000000000000000004", secret: "whsec_d" } });
  const scope = mockWebhookList(holded("holded-read-only-key"), [
    { id: "6b1b00000000000000000004", url: buildOurUrl(connectionId) },
  ]);
  const { status, body } = readFixture("error-missing-webhooks-write-scope.spec.json");
  scope.post(`/api/v2/webhooks/${missingId}/enable`).reply(status, body);

  const response = await call("POST", "/api/session", { body: { holdedKey: "holded-read-only-key" } });

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "The Holded API key needs the developers:webhooks.write permission." });
  expect(response.headers.get("set-cookie")).toBeNull();
});

it.each([
  ["a disconnected connection", "disconnected"],
  ["a purged connection", "purged"],
])("refuses a Holded key whose list holds only a webhook of %s", async (_case, state) => {
  const webhookId = "6b1b00000000000000000002";
  let connectionId = "0b8f3c1e-5a2d-4e6f-9a7b-1c2d3e4f5a6b";
  if (state === "disconnected") {
    ({ connectionId } = await seedConnection({ webhook: { id: webhookId, secret: "whsec_b" } }));
    await connections.disconnect(connectionId);
  }
  mockWebhookList(holded(holdedKey), [{ id: webhookId, url: buildOurUrl(connectionId) }]);

  const response = await call("POST", "/api/session", { body: { holdedKey } });

  expect(response.status).toBe(401);
  expect(response.headers.get("set-cookie")).toBeNull();
});

// The connection id is in every pay link: another Holded account can point a webhook at it.
it("refuses a Holded key whose webhook has our URL for the victim's connection but another id", async () => {
  const { connectionId } = await seedConnection({ webhook: { id: "6b1b00000000000000000003", secret: "whsec_c" } });
  mockWebhookList(holded("holded-attacker-key"), [
    { id: "6b1b0000000000000000000a", url: buildOurUrl(connectionId) },
  ]);

  const response = await call("POST", "/api/session", { body: { holdedKey: "holded-attacker-key" } });

  expect(response.status).toBe(401);
  expect(response.headers.get("set-cookie")).toBeNull();
});

// A wrong key must read as a wrong key, not as "no connection" or an outage.
it("refuses a Holded key that Holded refuses", async () => {
  const { status, body } = readFixture("error-invalid-key.json");
  holded("holded-revoked-key").get("/api/v2/webhooks").reply(status, body);

  const response = await call("POST", "/api/session", { body: { holdedKey: "holded-revoked-key" } });

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "Holded refused the API key." });
});

it("refuses a valid MONEI key whose account has no active connection", async () => {
  const { connectionId, moneiAccountId } = await seedConnection();
  await connections.disconnect(connectionId);
  mockAllowed(moneiAccountId);

  const response = await call("POST", "/api/session", { body: { moneiKey: "pk_test_disconnected_account" } });

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "No connection uses this API key." });
  expect(response.headers.get("set-cookie")).toBeNull();
});

it("refuses a MONEI key that MONEI refuses", async () => {
  await seedConnection({ moneiAccountId: "acct-refused-key" });
  nock(moneiApi)
    .get("/v1/allowed-payment-methods")
    .reply(401, { status: "ERROR", statusCode: 401, message: "Unauthorized" });

  const response = await call("POST", "/api/session", { body: { moneiKey: "pk_test_revoked" } });

  expect(response.status).toBe(401);
  expect(response.headers.get("set-cookie")).toBeNull();
});

it("refuses a pk_test_ key that MONEI reports as live", async () => {
  await seedConnection({ moneiAccountId: "acct-mode-mismatch", mode: "live" });
  mockAllowed("acct-mode-mismatch", true);

  const response = await call("POST", "/api/session", { body: { moneiKey: "pk_test_mislabelled" } });

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "The MONEI account mode does not match the API key." });
});

it("signs in with a MONEI key and keeps the stored key", async () => {
  const { connectionId } = await seedConnection({
    moneiAccountId: "acct-sign-in",
    moneiKey: "pk_test_stored_key",
  });
  mockAllowed("acct-sign-in");

  const response = await call("POST", "/api/session", { body: { moneiKey: "pk_test_other_key" } });

  expect(response.status).toBe(204);
  expect(await readSetCookieConnection(response)).toBe(connectionId);
  const stored = await connections.get(connectionId);
  expect(await secrets.decrypt(stored?.moneiKey ?? "")).toBe("pk_test_stored_key");
});

it("signs out with an expired session cookie", async () => {
  const response = await call("DELETE", "/api/session");

  expect(response.status).toBe(204);
  expect(response.headers.get("set-cookie")).toContain("__Host-holded-session=; Max-Age=0");
});

// An outage must not read as a wrong key: the merchant would replace a working key.
it("answers 503 with no session when Holded is down", async () => {
  holded(holdedKey).get("/api/v2/webhooks").reply(503);

  const response = await call("POST", "/api/session", { body: { holdedKey } });

  expect(response.status).toBe(503);
  expect(response.headers.get("set-cookie")).toBeNull();
});
