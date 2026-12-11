import { randomUUID } from "node:crypto";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { createConnection } from "../../src/connection/create.ts";
import { Deadline } from "../../src/deadline.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { createPayLinks } from "../../src/payLink.ts";
import {
  buildOurUrl,
  holded,
  holdedApi,
  mockAllowed,
  mockProbes,
  mockWebhookList,
  moneiApi,
  publicBaseUrl,
  readFixture,
  testEnv,
  useApiServer,
} from "./apiServer.ts";

const { table, call, seedConnection, buildCookie, connections, invoices, secrets } = useApiServer();
const ctx = createAppContext(testEnv, table);
const payLinks = createPayLinks(secrets);

const holdedKey = "holded-connect-key";
const moneiKey = "pk_test_connect_key";
const anotherConnection =
  "Another MONEI connection (maybe in test mode) uses this Holded account. Sign in and disconnect it first.";
const invoiceId = "6b1ae08e8f2124474a0fda3b";

function mockWebhookCreate(scope: nock.Scope, id = "6b1b000000000000000000c1") {
  return scope
    .post("/api/v2/webhooks")
    .reply(201, { ...readFixture("webhook-create.json").body, id, secret: "whsec_created_in_test" });
}

function buildTreasuryPage(ids: string[]) {
  const [account] = readFixture("treasury-accounts.spec.json").body.items as Record<string, unknown>[];
  return { items: ids.map((id) => ({ ...account, id })), cursor: null, has_more: false };
}

function mockTreasuries(scope: nock.Scope, ids: string[]) {
  return scope.get("/api/v2/treasury/accounts").reply(200, buildTreasuryPage(ids));
}

async function readCookie(response: Response) {
  return response.headers.get("set-cookie")?.split(";")[0];
}

describe("manual connect", () => {
  it("creates the connection, the guard and the webhook, and signs the merchant in", async () => {
    const accountId = `acct-${randomUUID()}`;
    mockAllowed(accountId);
    const scope = holded(holdedKey);
    mockProbes(scope);
    mockWebhookList(scope, []);
    mockWebhookList(scope, []);
    let webhookRequest: unknown;
    scope.post("/api/v2/webhooks", (body) => {
      webhookRequest = body;
      return true;
    }).reply(201, { ...readFixture("webhook-create.json").body, id: "6b1b000000000000000000c1", secret: "whsec_x" });

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({});
    const connection = await connections.getByAccount(accountId);
    expect(connection).toMatchObject({ mode: "test", webhookId: "6b1b000000000000000000c1", health: { webhook: "ok" } });
    expect(webhookRequest).toEqual({
      url: `${publicBaseUrl}/api/webhooks/holded/${connection?.connectionId}`,
      events: ["invoice.approve", "invoice.create", "invoice.update", "invoice.delete"],
    });
    expect(scope.isDone()).toBe(true);

    mockAllowed(accountId);
    const read = await call("GET", "/api/connection", { cookie: await readCookie(response) });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ connectionId: connection?.connectionId });
  });

  it("refuses an mk_ key", async () => {
    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey: "mk_test_restricted" } });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Use a MONEI API key that starts with pk_test_ or pk_live_." });
  });

  // The write probe is the only check of the write scope; the read probes cannot catch its loss.
  it.each([
    ["a read", "invoice", "error-missing-read-scope.json", "sales:invoices.read"],
    ["the write", "payment", "error-missing-write-scope.json", "sales:invoices.write"],
  ] as const)("refuses a Holded key that fails %s probe, naming the scope", async (_case, probe, fixture, scope) => {
    mockAllowed(`acct-${randomUUID()}`);
    mockProbes(holded(holdedKey), { probe, fixture });

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: `The Holded API key needs the ${scope} permission.` });
  });

  it("refuses an already connected MONEI account and creates no webhook", async () => {
    const { moneiAccountId } = await seedConnection();
    mockAllowed(moneiAccountId);
    const create = mockWebhookCreate(holded(holdedKey));

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This MONEI account is already connected. Sign in instead." });
    expect(create.isDone()).toBe(false);
  });

  it("refuses a Holded account whose webhook belongs to another active connection", async () => {
    const other = await seedConnection({ webhook: { id: "6b1b000000000000000000d1", secret: "whsec_d" } });
    const accountId = `acct-${randomUUID()}`;
    mockAllowed(accountId);
    const scope = holded(holdedKey);
    mockProbes(scope);
    mockWebhookList(scope, [{ id: "6b1b000000000000000000d1", url: buildOurUrl(other.connectionId) }]);
    const create = mockWebhookCreate(scope);

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: anotherConnection });
    expect(create.isDone()).toBe(false);
    expect(await connections.getByAccount(accountId)).toBeUndefined();
  });

  // Eight table writes: DynamoDB Local slows while the purge test runs in parallel.
  it("deletes our stale webhooks and leaves every other webhook alone", { timeout: 20_000 }, async () => {
    const disconnected = await seedConnection({ webhook: { id: "6b1b000000000000000000e1", secret: "whsec_e" } });
    await connections.disconnect(disconnected.connectionId);
    const active = await seedConnection({ webhook: { id: "6b1b000000000000000000e2", secret: "whsec_f" } });
    const stale = [
      { id: "6b1b000000000000000000e1", url: buildOurUrl(disconnected.connectionId) },
      { id: "6b1b000000000000000000e3", url: buildOurUrl(randomUUID()) },
      // Our URL for an active connection, but not the id it stored.
      { id: "6b1b000000000000000000e4", url: buildOurUrl(active.connectionId) },
    ];
    const foreign = [
      { id: "6b1b000000000000000000f1", url: "https://other.example.com/hooks/holded" },
      { id: "6b1b000000000000000000f2", url: `${publicBaseUrl}.evil.test/api/webhooks/holded/${active.connectionId}` },
      { id: "6b1b000000000000000000f3", url: `${buildOurUrl(active.connectionId)}/extra` },
    ];
    mockAllowed(`acct-${randomUUID()}`);
    const scope = holded(holdedKey);
    mockProbes(scope);
    mockWebhookList(scope, [...stale, ...foreign]);
    for (const { id } of stale) scope.delete(`/api/v2/webhooks/${id}`).reply(204);
    mockWebhookList(scope, foreign);
    mockWebhookCreate(scope);
    const foreignDeletes = foreign.map(({ id }) => nock(holdedApi).delete(`/api/v2/webhooks/${id}`).reply(204));

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({});
    expect(scope.isDone()).toBe(true);
    expect(foreignDeletes.map((mock) => mock.isDone())).toEqual([false, false, false]);
  });

  it.each([
    ["409", "webhook-conflict.json", 'Another Holded integration already receives "invoice.create".'],
    ["422", undefined, "Holded refused the webhook address."],
  ])("keeps the connection on a webhook %s and signs the merchant in", async (_case, fixture, reason) => {
    const accountId = `acct-${randomUUID()}`;
    mockAllowed(accountId);
    const scope = holded(holdedKey);
    mockProbes(scope);
    mockWebhookList(scope, []);
    mockWebhookList(scope, []);
    const reply = fixture
      ? readFixture(fixture)
      : { status: 422, body: { message: "The URL is not allowed. Only publicly accessible URLs are accepted." } };
    scope.post("/api/v2/webhooks").reply(reply.status, reply.body);

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ webhookError: reason });
    const connection = await connections.getByAccount(accountId);
    expect(connection?.health.webhook).toBe("missing");
    expect(await readCookie(response)).toMatch(/^__Host-holded-session=.+/);
  });
});

// The handler checks the account first; this is the race with a connect that lands in between.
it("createConnection refuses an account connected meanwhile and creates no webhook", async () => {
  const { moneiAccountId } = await seedConnection();
  const create = mockWebhookCreate(holded(holdedKey));

  const result = await createConnection(
    { moneiAccountId, mode: "test", moneiKey, holdedKey },
    ctx.openHolded(holdedKey, new Deadline(15_000)),
    ctx,
    new Deadline(15_000),
  );

  expect(result).toEqual({ alreadyConnected: true });
  expect(create.isDone()).toBe(false);
});

describe("PUT /api/connection", () => {
  it("replaces the MONEI key with a key of the same account", async () => {
    const { connectionId, moneiAccountId } = await seedConnection({ moneiKey: "pk_test_old" });
    mockAllowed(moneiAccountId);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { moneiKey: "pk_test_new" },
    });

    expect(response.status).toBe(204);
    expect(await secrets.decrypt((await connections.get(connectionId))?.moneiKey ?? "")).toBe("pk_test_new");
  });

  it("refuses a MONEI key of another account", async () => {
    const { connectionId } = await seedConnection({ moneiKey: "pk_test_old" });
    mockAllowed("acct-someone-else");

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { moneiKey: "pk_test_foreign" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "This MONEI API key belongs to another MONEI account." });
    expect(await secrets.decrypt((await connections.get(connectionId))?.moneiKey ?? "")).toBe("pk_test_old");
  });

  // A key that only reads webhooks still sees ours, but cannot re-enable, recreate or delete it.
  it("refuses a replacement Holded key that may not write webhooks", async () => {
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000a5", secret: "whsec_w" } });
    mockProbes(holded("holded-webhooks-read-key"), {
      probe: "webhookWrite",
      fixture: "error-missing-webhooks-write-scope.spec.json",
    });

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-webhooks-read-key" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "The Holded API key needs the developers:webhooks.write permission." });
    expect(await secrets.decrypt((await connections.get(connectionId))?.holdedKey ?? "")).toBe("holded-seeded-key");
  });

  it("refuses a Holded key that sees neither our webhook nor our newest invoice", async () => {
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000a1", secret: "whsec_g" } });
    await invoices.upsertFromWebhook(connectionId, invoiceId, "SPK-2026-001");
    const scope = holded("holded-other-company");
    mockProbes(scope);
    mockWebhookList(scope, []);
    scope.get("/api/v2/webhooks/6b1b000000000000000000a1").reply(404, readFixture("webhook-not-found.json").body);
    scope.get(`/api/v2/invoices/${invoiceId}`).reply(404, readFixture("invoice-not-found.json").body);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-other-company" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "This Holded API key belongs to another Holded company." });
    expect(await secrets.decrypt((await connections.get(connectionId))?.holdedKey ?? "")).toBe("holded-seeded-key");
  });

  // The daily check marks a gone webhook missing only after it runs; with the old key revoked,
  // this key is the merchant's only way to keep the connection and its links.
  it("accepts a key that reads our newest invoice when our webhook is gone, and marks the webhook missing", async () => {
    const webhookId = "6b1b000000000000000000a4";
    const { connectionId } = await seedConnection({ webhook: { id: webhookId, secret: "whsec_n" } });
    await connections.update(connectionId, { treasuryId: "507f1f77bcf86cd799439011" });
    await invoices.upsertFromWebhook(connectionId, invoiceId, "SPK-2026-001");
    const scope = holded("holded-new-key");
    mockProbes(scope);
    mockWebhookList(scope, []);
    scope.get(`/api/v2/webhooks/${webhookId}`).reply(404, readFixture("webhook-not-found.json").body);
    scope.get(`/api/v2/invoices/${invoiceId}`).reply(200, readFixture("invoice-partial.json").body);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-new-key" },
    });

    expect(response.status).toBe(204);
    const after = await connections.get(connectionId);
    expect(await secrets.decrypt(after?.holdedKey ?? "")).toBe("holded-new-key");
    expect(after?.health.webhook).toBe("missing");
    // The invoice read proves the same company, so its treasury account stays.
    expect(after?.treasuryId).toBe("507f1f77bcf86cd799439011");
  });

  // With no webhook to see and no invoice to read, the key may be of another Holded company:
  // the old company's treasury id would go with every booking.
  it.each([
    ["removes the stored treasury account", undefined, undefined],
    ["stores the treasury account sent with the key", "6b1b0000000000000000aa01", "6b1b0000000000000000aa01"],
  ])("with the webhook missing and no invoice, %s", async (_case, treasuryId, expected) => {
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000a6", secret: "whsec_t" } });
    const stored = await connections.get(connectionId);
    await connections.setHealth(connectionId, stored?.holdedKey ?? "", { webhook: "missing" });
    await connections.update(connectionId, { treasuryId: "507f1f77bcf86cd799439011" });
    const scope = holded("holded-unproven-key");
    mockProbes(scope);
    mockWebhookList(scope, []);
    if (treasuryId) mockTreasuries(scope, [treasuryId]);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-unproven-key", ...(treasuryId && { treasuryId }) },
    });

    expect(response.status).toBe(204);
    expect((await connections.get(connectionId))?.treasuryId).toBe(expected);
  });

  // A 404 does not tell a deleted webhook from another company's key, and the old webhook may
  // still deliver events: with no invoice to read, nothing proves the company.
  it("refuses a key that cannot see our webhook when there is no invoice to check", async () => {
    const webhookId = "6b1b000000000000000000a5";
    const { connectionId } = await seedConnection({ webhook: { id: webhookId, secret: "whsec_o" } });
    const scope = holded("holded-unproven-key");
    mockProbes(scope);
    mockWebhookList(scope, []);
    scope.get(`/api/v2/webhooks/${webhookId}`).reply(404, readFixture("webhook-not-found.json").body);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-unproven-key" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error:
        "Holded does not show this connection's webhook to this key, and there is no invoice to check the key with. If the key is of the same Holded account, disconnect and connect again.",
    });
    expect(await secrets.decrypt((await connections.get(connectionId))?.holdedKey ?? "")).toBe("holded-seeded-key");
  });

  it.each([
    ["accepts a key that reads our newest invoice", 200, 204],
    ["refuses a key that gets 404 on it", 404, 400],
  ])("with the webhook missing, %s", async (_case, holdedStatus, status) => {
    // As after a sweep 404: the old webhook id stays, the health says missing.
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000a3", secret: "whsec_m" } });
    const stored = await connections.get(connectionId);
    await connections.setHealth(connectionId, stored?.holdedKey ?? "", { webhook: "missing" });
    await invoices.upsertFromWebhook(connectionId, invoiceId, "SPK-2026-001");
    const scope = holded("holded-new-key");
    mockProbes(scope);
    mockWebhookList(scope, []);
    scope
      .get(`/api/v2/invoices/${invoiceId}`)
      .reply(holdedStatus, readFixture(holdedStatus === 200 ? "invoice-partial.json" : "invoice-not-found.json").body);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-new-key" },
    });

    expect(response.status).toBe(status);
    expect(scope.isDone()).toBe(true);
  });

  // With no webhook and no invoice, a key of another Holded company passes the proof: a Recreate
  // that stores the old company's webhook meanwhile must not end up next to the new key.
  it.each([
    ["no webhook", false],
    ["a webhook marked missing", true],
  ])("refuses the key change when a Recreate stored a webhook after the proof read a connection with %s", async (_case, hasOldWebhook) => {
    const { connectionId } = await seedConnection(
      hasOldWebhook ? { webhook: { id: "6b1b000000000000000000cf", secret: "whsec_q" } } : {},
    );
    if (hasOldWebhook) {
      const stored = await connections.get(connectionId);
      await connections.setHealth(connectionId, stored?.holdedKey ?? "", { webhook: "missing" });
    }
    const webhookId = "6b1b000000000000000000ce";
    const scope = holded("holded-other-company");
    mockProbes(scope);
    scope.get("/api/v2/webhooks").reply(async () => {
      await connections.update(connectionId, { webhook: { id: webhookId, secret: await secrets.encrypt("whsec_p") } });
      return [200, { items: [], cursor: null, has_more: false }];
    });

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-other-company" },
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "The Holded webhook changed meanwhile. Try again." });
    const after = await connections.get(connectionId);
    expect(await secrets.decrypt(after?.holdedKey ?? "")).toBe("holded-seeded-key");
    expect(after?.webhookId).toBe(webhookId);
  });

  // Bookings go to the treasury the merchant picked; a dropped field would send them to Holded's default.
  it("stores the treasury account the merchant picks and refuses an id Holded never makes", async () => {
    const { connectionId } = await seedConnection();
    const cookie = await buildCookie(connectionId);
    mockTreasuries(holded("holded-seeded-key"), ["507f1f77bcf86cd799439011"]);

    const saved = await call("PUT", "/api/connection", { cookie, body: { treasuryId: "507f1f77bcf86cd799439011" } });
    const refused = await call("PUT", "/api/connection", { cookie, body: { treasuryId: "not-an-id" } });

    expect(saved.status).toBe(204);
    expect(refused.status).toBe(400);
    expect((await connections.get(connectionId))?.treasuryId).toBe("507f1f77bcf86cd799439011");
  });

  // A settings page opened before a Holded company change still lists the old company's accounts.
  it("refuses a treasury account that the connected Holded company does not list", async () => {
    const { connectionId } = await seedConnection();
    mockTreasuries(holded("holded-seeded-key"), ["507f1f77bcf86cd799439011"]);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { treasuryId: "6b1b0000000000000000aa02" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "This treasury account is not in the connected Holded company. Reload the page.",
    });
    expect((await connections.get(connectionId))?.treasuryId).toBeUndefined();
  });

  // The account was checked with the old key; the new key may be of another company.
  it("refuses a treasury account when the Holded key is replaced while it is checked", async () => {
    const { connectionId } = await seedConnection();
    const newKey = await secrets.encrypt("holded-replaced-key");
    holded("holded-seeded-key")
      .get("/api/v2/treasury/accounts")
      .reply(async () => {
        await connections.update(connectionId, { holdedKey: newKey });
        return [200, buildTreasuryPage(["507f1f77bcf86cd799439011"])];
      });

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { treasuryId: "507f1f77bcf86cd799439011" },
    });

    expect(response.status).toBe(409);
    expect((await connections.get(connectionId))?.treasuryId).toBeUndefined();
  });

  it("keeps the connection and its webhook when the Holded key changes, and marks the key healthy", async () => {
    const webhookId = "6b1b000000000000000000a2";
    const { connectionId } = await seedConnection({ webhook: { id: webhookId, secret: "whsec_h" } });
    const before = await connections.get(connectionId);
    await connections.setHealth(connectionId, before?.holdedKey ?? "", { holdedKey: "invalid" });
    const token = await payLinks.createPayToken({ connectionId, invoiceId });
    const scope = holded("holded-replacement-key");
    mockProbes(scope);
    mockWebhookList(scope, [{ id: webhookId, url: buildOurUrl(connectionId) }]);
    scope.get(`/api/v2/webhooks/${webhookId}`).reply(200, readFixture("webhook-get.json").body);

    const response = await call("PUT", "/api/connection", {
      cookie: await buildCookie(connectionId),
      body: { holdedKey: "holded-replacement-key" },
    });

    expect(response.status).toBe(204);
    const after = await connections.get(connectionId);
    expect(after).toMatchObject({ webhookId, health: { holdedKey: "ok" } });
    expect(after?.disconnectedAt).toBeUndefined();
    expect(await secrets.decrypt(after?.holdedKey ?? "")).toBe("holded-replacement-key");
    expect(await payLinks.readPayToken(token)).toEqual({ connectionId, invoiceId });
  });
});

describe("GET /api/connection", () => {
  it("keeps the keys, the webhook secret and every ciphertext out of the view", async () => {
    const { connectionId, moneiAccountId } = await seedConnection({
      moneiKey: "pk_test_view_leak_check",
      holdedKey: "holded-view-leak-check",
      webhook: { id: "6b1b000000000000000000b1", secret: "whsec_view_leak_check" },
    });
    mockAllowed(moneiAccountId);

    const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      connectionId,
      moneiAccountId,
      mode: "test",
      health: { webhook: "ok", holdedKey: "ok", checkedAt: expect.any(Number) },
      moneiKey: "ok",
    });
    const stored = await connections.get(connectionId);
    for (const secret of [
      "pk_test_view_leak_check",
      "holded-view-leak-check",
      "whsec_view_leak_check",
      stored?.moneiKey,
      stored?.holdedKey,
      stored?.webhookSecret,
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("warns when MONEI refuses the stored key", async () => {
    const { connectionId } = await seedConnection();
    nock(moneiApi)
      .get("/v1/allowed-payment-methods")
      .reply(401, { status: "ERROR", statusCode: 401, message: "Unauthorized" });

    const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

    expect(await response.json()).toMatchObject({ moneiKey: "refused" });
  });

  it("lists the Holded treasury accounts", async () => {
    const { connectionId } = await seedConnection();
    const scope = holded("holded-seeded-key");
    scope.get("/api/v2/treasury/accounts").reply(200, readFixture("treasury-accounts.spec.json").body);

    const response = await call("GET", "/api/treasuries", { cookie: await buildCookie(connectionId) });

    expect(await response.json()).toEqual({
      treasuries: [{ id: "507f1f77bcf86cd799439011", name: "Main bank account" }],
    });
  });
});

describe("POST /api/connection/webhook", () => {
  it("replaces a missing webhook for the same connection and deletes a stray one", async () => {
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000c0", secret: "whsec_i" } });
    const stored = await connections.get(connectionId);
    await connections.setHealth(connectionId, stored?.holdedKey ?? "", { webhook: "missing" });
    const token = await payLinks.createPayToken({ connectionId, invoiceId });
    const scope = holded("holded-seeded-key");
    mockWebhookList(scope, [{ id: "6b1b000000000000000000c9", url: buildOurUrl(connectionId) }]);
    scope.delete("/api/v2/webhooks/6b1b000000000000000000c9").reply(204);
    let webhookUrl: unknown;
    scope.post("/api/v2/webhooks", (body) => {
      webhookUrl = body.url;
      return true;
    }).reply(201, { ...readFixture("webhook-create.json").body, id: "6b1b000000000000000000c2", secret: "whsec_j" });

    const response = await call("POST", "/api/connection/webhook", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(204);
    expect(scope.isDone()).toBe(true);
    expect(webhookUrl).toBe(buildOurUrl(connectionId));
    expect(await connections.get(connectionId)).toMatchObject({
      webhookId: "6b1b000000000000000000c2",
      health: { webhook: "ok" },
    });
    expect(await payLinks.readPayToken(token)).toEqual({ connectionId, invoiceId });
  });

  it("names the event another integration holds when Holded refuses the webhook, and keeps the health missing", async () => {
    const { connectionId } = await seedConnection();
    const scope = holded("holded-seeded-key");
    mockWebhookList(scope, []);
    const { status, body } = readFixture("webhook-conflict.json");
    scope.post("/api/v2/webhooks").reply(status, body);

    const response = await call("POST", "/api/connection/webhook", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: 'Another Holded integration already receives "invoice.create".' });
    expect((await connections.get(connectionId))?.health.webhook).toBe("missing");
  });

  // Holded creates the webhook before setup stores its id: a concurrent connect saw it as stale,
  // deleted it, and setup then stored a deleted webhook as healthy.
  it("keeps the webhook it is creating when a concurrent connect clears stale webhooks", async () => {
    const { connectionId } = await seedConnection();
    const webhookId = "6b1b000000000000000000ca";
    const scope = holded("holded-seeded-key");
    mockWebhookList(scope, []);
    mockAllowed(`acct-${randomUUID()}`);
    let concurrent: Response | undefined;
    scope.post("/api/v2/webhooks").reply(async () => {
      mockProbes(scope);
      mockWebhookList(scope, [{ id: webhookId, url: buildOurUrl(connectionId) }]);
      concurrent = await call("POST", "/api/connection", { body: { holdedKey: "holded-seeded-key", moneiKey } });
      return [201, { ...readFixture("webhook-create.json").body, id: webhookId, secret: "whsec_l" }];
    });
    const remove = nock(holdedApi).delete(`/api/v2/webhooks/${webhookId}`).reply(204);

    const response = await call("POST", "/api/connection/webhook", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(204);
    expect(concurrent?.status).toBe(400);
    expect(await concurrent?.json()).toEqual({
      error: "A Holded webhook is being set up for this Holded account. Try again in a minute.",
    });
    expect(remove.isDone()).toBe(false);
    expect(await connections.get(connectionId)).toMatchObject({ webhookId, health: { webhook: "ok" } });
  });

  // With no webhook and no invoice, a key of another Holded account is accepted: a Recreate with
  // the old key must not store the old account's webhook as healthy next to the new key.
  it("deletes the webhook it created and stores nothing when the Holded key is replaced meanwhile", async () => {
    const { connectionId } = await seedConnection();
    const webhookId = "6b1b000000000000000000cd";
    const scope = holded("holded-seeded-key");
    mockWebhookList(scope, []);
    scope.post("/api/v2/webhooks").reply(async () => {
      await connections.update(connectionId, { holdedKey: await secrets.encrypt("holded-other-account-key") });
      return [201, { ...readFixture("webhook-create.json").body, id: webhookId, secret: "whsec_n" }];
    });
    const remove = scope.delete(`/api/v2/webhooks/${webhookId}`).reply(204);

    const response = await call("POST", "/api/connection/webhook", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "The connection was disconnected or its Holded key was replaced. Try again.",
    });
    expect(remove.isDone()).toBe(true);
    expect((await connections.get(connectionId))?.webhookId).toBeUndefined();
  });

  // The webhook looked stale in the list, but its setup stored it before this request took the
  // connection's lock: deleting it would leave the stored webhook gone.
  it("keeps a listed webhook that its connection stored before the delete took the lock", async () => {
    const { connectionId } = await seedConnection();
    const webhookId = "6b1b000000000000000000cb";
    const strayId = "6b1b000000000000000000cc";
    mockAllowed(`acct-${randomUUID()}`);
    const scope = holded(holdedKey);
    mockProbes(scope);
    mockWebhookList(scope, [
      { id: strayId, url: buildOurUrl(randomUUID()) },
      { id: webhookId, url: buildOurUrl(connectionId) },
    ]);
    scope.delete(`/api/v2/webhooks/${strayId}`).reply(async () => {
      await connections.update(connectionId, { webhook: { id: webhookId, secret: await secrets.encrypt("whsec_m") } });
      return [204];
    });
    const remove = nock(holdedApi).delete(`/api/v2/webhooks/${webhookId}`).reply(204);

    const response = await call("POST", "/api/connection", { body: { holdedKey, moneiKey } });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: anotherConnection });
    expect(remove.isDone()).toBe(false);
    expect((await connections.get(connectionId))?.webhookId).toBe(webhookId);
  });

  // A second press would otherwise get Holded's 409 for our own webhook.
  it("creates nothing when the connection's own webhook is there", async () => {
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000c3", secret: "whsec_k" } });
    const scope = holded("holded-seeded-key");
    mockWebhookList(scope, [{ id: "6b1b000000000000000000c3", url: buildOurUrl(connectionId) }]);
    const create = mockWebhookCreate(scope);

    const response = await call("POST", "/api/connection/webhook", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(204);
    expect(create.isDone()).toBe(false);
  });
});

describe("DELETE /api/connection", () => {
  // The merchant would read "disconnected" while the connection stays active with no webhook.
  it("answers 409 and keeps the webhook when the disconnect write loses a transaction conflict", async () => {
    const { connectionId } = await seedConnection({ webhook: { id: "6b1b000000000000000000d8", secret: "whsec_p" } });
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    vi.spyOn(client, "send").mockImplementation(((command: unknown) =>
      command instanceof TransactWriteCommand
        ? Promise.reject(
            new TransactionCanceledException({
              message: "Transaction cancelled",
              $metadata: {},
              CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }, { Code: "None" }],
            }),
          )
        : send(command)) as typeof client.send);
    const remove = holded("holded-seeded-key").delete("/api/v2/webhooks/6b1b000000000000000000d8").reply(204);

    const response = await call("DELETE", "/api/connection", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(409);
    expect(remove.isDone()).toBe(false);
    expect((await connections.get(connectionId))?.disconnectedAt).toBeUndefined();
  });

  it("disconnects without a MONEI call and frees the account, even when the webhook delete fails", async () => {
    const { connectionId, moneiAccountId } = await seedConnection({
      webhook: { id: "6b1b000000000000000000d9", secret: "whsec_l" },
    });
    const monei = nock(moneiApi).get(/.*/).reply(200, {}).post(/.*/).reply(200, {});
    const remove = holded("holded-seeded-key").delete("/api/v2/webhooks/6b1b000000000000000000d9").reply(503);

    const response = await call("DELETE", "/api/connection", { cookie: await buildCookie(connectionId) });

    expect(response.status).toBe(204);
    expect(remove.isDone()).toBe(true);
    expect(monei.pendingMocks()).toHaveLength(2);
    expect((await connections.get(connectionId))?.disconnectedAt).toEqual(expect.any(Number));
    expect(await connections.create({ moneiAccountId, mode: "test", moneiKey: "enc", holdedKey: "enc" })).toEqual(
      expect.any(String),
    );
  });
});
