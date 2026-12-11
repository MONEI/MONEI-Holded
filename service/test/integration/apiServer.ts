import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import nock from "nock";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createConnections, type Mode } from "../../src/db/connections.ts";
import { createInvoices } from "../../src/db/invoices.ts";
import { createNodeServer } from "../../src/entries/http.ts";
import { createRouter } from "../../src/entries/router.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { readEnv } from "../../src/env.ts";
import { createSessions } from "../../src/session.ts";
import { useLocalTable } from "./localTable.ts";

export const publicBaseUrl = "https://app.example.test";
export const holdedApi = "https://api.holded.test";
export const moneiApi = "https://api.monei.com";
export const missingId = "000000000000000000000000";

export const testEnv = readEnv({
  STAGE: "local",
  PUBLIC_BASE_URL: publicBaseUrl,
  AWS_REGION: "eu-west-1",
  DYNAMODB_ENDPOINT: process.env.DYNAMODB_ENDPOINT,
  ENCRYPTION_KEY: "a".repeat(43),
  HOLDED_API_URL: holdedApi,
});

export function readFixture(name: string): { status: number; body: Record<string, unknown> } {
  return JSON.parse(readFileSync(new URL(`../fixtures/holded/${name}`, import.meta.url), "utf8"));
}

/** Holded requests made with `apiKey`. */
export function holded(apiKey: string) {
  return nock(holdedApi, { reqheaders: { authorization: `Bearer ${apiKey}` } });
}

/** The webhook write probe of a key that may write webhooks. */
export function mockWebhookWriteProbe(scope: nock.Scope) {
  const { status, body } = readFixture("webhook-not-found.json");
  return scope.post(`/api/v2/webhooks/${missingId}/enable`).reply(status, body);
}

/** The five key probes; `failing` replaces one probe's reply with a fixture. */
export function mockProbes(
  scope: nock.Scope,
  failing?: { probe: "treasuries" | "invoice" | "contact" | "payment" | "webhookWrite"; fixture: string },
) {
  const replies = {
    treasuries: readFixture("treasury-accounts.spec.json"),
    invoice: readFixture("invoice-not-found.json"),
    contact: readFixture("invoice-not-found.json"),
    payment: readFixture("invoice-payment-probe-not-found.json"),
    webhookWrite: readFixture("webhook-not-found.json"),
  };
  if (failing) replies[failing.probe] = readFixture(failing.fixture);
  return scope
    .get("/api/v2/treasury/accounts")
    .reply(replies.treasuries.status, replies.treasuries.body)
    .get(`/api/v2/invoices/${missingId}`)
    .reply(replies.invoice.status, replies.invoice.body)
    .get(`/api/v2/contacts/${missingId}`)
    .reply(replies.contact.status, replies.contact.body)
    .post(`/api/v2/invoices/${missingId}/payments`)
    .reply(replies.payment.status, replies.payment.body)
    .post(`/api/v2/webhooks/${missingId}/enable`)
    .reply(replies.webhookWrite.status, replies.webhookWrite.body);
}

export function buildWebhook(id: string, url: string) {
  return {
    id,
    url,
    events: ["invoice.approve", "invoice.create", "invoice.update", "invoice.delete"],
    version: "v1",
    description: "",
    enabled: true,
    created_at: "2026-12-10T19:24:49+00:00",
    updated_at: null,
  };
}

export function mockWebhookList(scope: nock.Scope, webhooks: { id: string; url: string }[]) {
  return scope.get("/api/v2/webhooks").reply(200, {
    items: webhooks.map(({ id, url }) => buildWebhook(id, url)),
    cursor: null,
    has_more: false,
  });
}

export function buildOurUrl(connectionId: string) {
  return `${publicBaseUrl}/api/webhooks/holded/${connectionId}`;
}

export function mockAllowed(accountId: string, livemode = false) {
  return nock(moneiApi)
    .get("/v1/allowed-payment-methods")
    .reply(200, { accountId, livemode, paymentMethods: ["card"] });
}

export function useApiServer() {
  const table = useLocalTable();
  const server = createNodeServer({ env: testEnv, router: createRouter(createAppContext(testEnv, table)) });
  const secrets = createSecrets(testEnv);
  const connections = createConnections(table);
  const invoices = createInvoices(table);
  const sessions = createSessions(secrets);
  let origin: string;

  beforeAll(async () => {
    nock.disableNetConnect();
    nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local|dynamodb-test):\d+$/);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test server address");
    origin = `http://127.0.0.1:${address.port}`;
  });
  afterEach(() => {
    nock.cleanAll();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    await closed;
  });

  /**
   * Sends the exact Origin unless `origin` says otherwise (`undefined` sends none). `rawBody` is
   * sent byte for byte (a signed webhook body); `body` is sent as JSON.
   */
  function call(
    method: string,
    path: string,
    options: {
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
      cookie?: string;
      origin?: string | undefined;
    } = { origin: publicBaseUrl },
  ) {
    const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
    const sentOrigin = "origin" in options ? options.origin : publicBaseUrl;
    if (sentOrigin !== undefined) headers.origin = sentOrigin;
    if (options.cookie) headers.cookie = options.cookie;
    return fetch(`${origin}${path}`, {
      method,
      headers,
      // A pay POST answers with a redirect to MONEI; tests read its Location.
      redirect: "manual",
      body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    });
  }

  /** A connection with encrypted keys; `webhook` stores its id and secret, as a created webhook does. */
  async function seedConnection({
    moneiAccountId = `acct-${randomUUID()}`,
    mode = "test",
    moneiKey = "pk_test_seeded_key",
    holdedKey = "holded-seeded-key",
    webhook,
  }: {
    moneiAccountId?: string;
    mode?: Mode;
    moneiKey?: string;
    holdedKey?: string;
    webhook?: { id: string; secret: string };
  } = {}) {
    const connectionId = await connections.create({
      moneiAccountId,
      mode,
      moneiKey: await secrets.encrypt(moneiKey),
      holdedKey: await secrets.encrypt(holdedKey),
    });
    if (!connectionId) throw new Error("Connection was not created");
    if (webhook) {
      await connections.update(connectionId, {
        webhook: { id: webhook.id, secret: await secrets.encrypt(webhook.secret) },
      });
    }
    return { connectionId, moneiAccountId };
  }

  async function buildCookie(connectionId: string) {
    return (await sessions.createSessionCookie(connectionId)).split(";")[0];
  }

  return { table, secrets, connections, invoices, sessions, call, seedConnection, buildCookie };
}
