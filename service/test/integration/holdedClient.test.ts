import { readFileSync } from "node:fs";
import nock from "nock";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { createHoldedClient } from "../../src/holded/client.ts";
import { createMoneiClient } from "../../src/monei/client.ts";

const api = "https://api.holded.test";
const apiKey = "holded-client-fixture-key";
const userAgent = "MONEI/Holded/1.0.0 (Node v26.1.0)";
const invoiceId = "6b1ae08e8f2124474a0fda3b";

type Fixture = { status: number; headers?: Record<string, string>; body: Record<string, unknown> };

function readFixture(name: string): Fixture {
  return JSON.parse(readFileSync(new URL(`../fixtures/holded/${name}`, import.meta.url), "utf8"));
}

function createClient(deadline?: Deadline) {
  return createHoldedClient({ apiKey, baseUrl: api, userAgent, deadline });
}

function replyWith(scope: nock.Interceptor, name: string) {
  const fixture = readFixture(name);
  return scope.reply(fixture.status, fixture.body, fixture.headers);
}

beforeEach(() => nock.disableNetConnect());
afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
  vi.restoreAllMocks();
});

it("reads an invoice in dot format and returns amounts in cents", async () => {
  const mock = replyWith(
    nock(api, {
      reqheaders: {
        authorization: `Bearer ${apiKey}`,
        "x-number-format": "dot",
        "x-decimals": "2",
        "user-agent": userAgent,
      },
    }).get(`/api/v2/invoices/${invoiceId}`),
    "invoice-partial.json",
  );

  await expect(createClient().getInvoice(invoiceId)).resolves.toEqual({
    id: invoiceId,
    documentNumber: "SPK-2026-001",
    contactId: "6b1ae0728ac4976d5d01e0f4",
    currency: "EUR",
    language: "en",
    status: "partial",
    draft: false,
    pendingAmount: 100000,
    payments: [{ id: "6b1ae13c06d13f792b0b37fb", amount: 23456 }],
  });
  expect(mock.isDone()).toBe(true);
});

it.each([
  ["a month 429", "rate-limit-month.spec.json", { status: 429, kind: "monthLimit", retryAt: 1798761600000 }],
  ["a minute 429", "rate-limit-minute.spec.json", { status: 429, kind: "retryable", retryAt: undefined }],
  ["a 403", "error-missing-write-scope.json", { status: 403, kind: "refused", scope: "sales:invoices.write" }],
  ["a 404", "invoice-not-found.json", { status: 404, kind: "refused", scope: undefined }],
])("classifies %s", async (_case, fixture, expected) => {
  replyWith(nock(api).get(`/api/v2/invoices/${invoiceId}`), fixture);

  await expect(createClient().getInvoice(invoiceId)).rejects.toMatchObject({ name: "HoldedError", ...expected });
});

it.each([
  [401, { detail: "Unauthorized" }, "unauthorized"],
  [422, { message: "The URL is not allowed. Only publicly accessible URLs are accepted." }, "refused"],
  // A proxy error page is not JSON; it must still be retried, not surface as a parse error.
  [502, "<html><body>Bad Gateway</body></html>", "retryable"],
])("classifies a %i as %s", async (status, body, kind) => {
  nock(api).get(`/api/v2/invoices/${invoiceId}`).reply(status, body);

  await expect(createClient().getInvoice(invoiceId)).rejects.toMatchObject({ status, kind });
});

// Without the reset header the month window still decides; a retryable kind would spend every booking attempt.
it("falls back to Retry-After for a month 429 with no reset", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_796_000_000_000);
  nock(api)
    .get(`/api/v2/invoices/${invoiceId}`)
    .reply(429, { status: 429 }, { "x-ratelimit-window": "month", "retry-after": "3600" });

  await expect(createClient().getInvoice(invoiceId)).rejects.toMatchObject({
    kind: "monthLimit",
    retryAt: 1_796_003_600_000,
  });
});

it("names the event another webhook holds on a 409", async () => {
  replyWith(nock(api).post("/api/v2/webhooks"), "webhook-conflict.json");

  await expect(createClient().createWebhook("https://holded.monei.com/api/webhooks/holded/c1")).rejects.toMatchObject({
    status: 409,
    kind: "refused",
    event: "invoice.create",
  });
});

// fetch is stubbed here: nock's interceptor breaks undici when a delayed reply is aborted (as saleor customers.test.ts).
it("turns a reply slower than the request deadline into a retryable error", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    const signal = init?.signal;
    if (!signal) return Promise.reject(new TypeError("Holded call without a deadline"));
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const started = performance.now();

  await expect(createClient(new Deadline(2_000)).getInvoice(invoiceId)).rejects.toMatchObject({
    name: "HoldedError",
    kind: "retryable",
    status: undefined,
  });
  // The 2 s budget less the 1 s response reserve.
  expect(performance.now() - started).toBeLessThan(1_500);
});

// Task 1 saw Holded calls of up to 15 s; the 8 s MONEI cap would cut a 9 s Holded read.
it("waits 9 s for Holded but not for MONEI", { timeout: 25_000 }, async () => {
  nock(api).get(`/api/v2/invoices/${invoiceId}`).delay(9_000).reply(200, readFixture("invoice-partial.json").body);
  nock("https://api.monei.com").get("/v1/payments/p1").delay(9_000).reply(200, { id: "p1" });

  const [holded, monei] = await Promise.allSettled([
    createClient(new Deadline(30_000)).getInvoice(invoiceId),
    createMoneiClient("pk" + "_test_cap_fixture", new Deadline(30_000)).getPayment("p1"),
  ]);

  expect(holded.status).toBe("fulfilled");
  expect(monei).toMatchObject({ status: "rejected", reason: { name: "CanceledError" } });
});

it("follows the webhook list cursor until has_more is false", async () => {
  const page2 = readFixture("webhooks-list.json").body;
  const first = { id: "6b1afc81015b19f36f0adc00", url: "https://other.example/hook", events: ["payment.create"] };
  nock(api)
    .get("/api/v2/webhooks")
    .reply(200, { items: [{ ...first, enabled: false }], cursor: "page-2", has_more: true })
    .get("/api/v2/webhooks")
    .query({ cursor: "page-2" })
    .reply(200, page2);

  const webhooks = await createClient().listWebhooks();

  expect(webhooks.map(({ id, enabled }) => ({ id, enabled }))).toEqual([
    { id: "6b1afc81015b19f36f0adc00", enabled: false },
    { id: "6b1afc81015b19f36f0adc75", enabled: true },
  ]);
});

// Every page costs the merchant's shared monthly quota: a cursor that does not move must not loop.
it.each([
  ["no cursor", null, 1],
  ["the same cursor again", "page-2", 2],
])("stops when a page says has_more with %s", async (_case, cursor, calls) => {
  let requests = 0;
  nock(api)
    .get("/api/v2/webhooks")
    .query(true)
    .times(3)
    .reply(200, () => {
      requests += 1;
      return { items: [], cursor, has_more: true };
    });

  await expect(createClient().listWebhooks()).rejects.toThrow("pagination");
  expect(requests).toBe(calls);
});

it("reads when and why Holded disabled a webhook", async () => {
  const { body } = readFixture("webhook-get.json");
  nock(api)
    .get(`/api/v2/webhooks/${body.id}`)
    .reply(200, {
      ...body,
      enabled: false,
      disable: { at: "2026-12-10T19:30:00+00:00", reason: "Endpoint returning 5xx errors", by: null },
    });

  await expect(createClient().getWebhook(String(body.id))).resolves.toMatchObject({
    enabled: false,
    disabledAt: 1796931000000,
    disabledReason: "Endpoint returning 5xx errors",
  });
});

it("subscribes a new webhook to the four invoice events and returns its secret", async () => {
  const { body } = readFixture("webhook-create.json");
  const url = "https://holded.monei.com/api/webhooks/holded/c1";
  nock(api)
    .post("/api/v2/webhooks", { url, events: ["invoice.approve", "invoice.create", "invoice.update", "invoice.delete"] })
    .reply(201, body);

  await expect(createClient().createWebhook(url)).resolves.toEqual({
    id: "6b1ae04e19f5b836f2041ec1",
    secret: "<webhook secret, 70 characters>",
  });
});

it("accepts the empty 204 of enable and delete", async () => {
  const mock = nock(api).post("/api/v2/webhooks/w1/enable").reply(204).delete("/api/v2/webhooks/w1").reply(204);
  const client = createClient();

  await client.enableWebhook("w1");
  await client.deleteWebhook("w1");

  expect(mock.isDone()).toBe(true);
});

it("records a payment with a dot amount and no treasury when none is set", async () => {
  const mock = replyWith(
    nock(api).post(`/api/v2/invoices/${invoiceId}/payments`, {
      amount: "121.00",
      currency: "EUR",
      date: "2026-12-10",
      description: "MONEI TEST af6029f80f5fc73a8ad2753eea0b1be0 · card",
    }),
    "invoice-payment-created.json",
  );

  await createClient().createInvoicePayment(invoiceId, {
    amount: 12100,
    date: "2026-12-10",
    description: "MONEI TEST af6029f80f5fc73a8ad2753eea0b1be0 · card",
  });

  expect(mock.isDone()).toBe(true);
});
