import { createHmac, randomUUID } from "node:crypto";
import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { createLocks } from "../../src/db/locks.ts";
import { createPayLinks } from "../../src/payLink.ts";
import { holded, mockAllowed, moneiApi, readFixture, useApiServer } from "./apiServer.ts";

const { table, call, seedConnection, connections, invoices, secrets } = useApiServer();
const locks = createLocks(table);
const payLinks = createPayLinks(secrets);

type WebhookFixture = { headers: Record<string, string>; body: string; secret?: string };
const readWebhook = (name: string) => readFixture(`webhooks/${name}`) as unknown as WebhookFixture;

// Every webhook fixture is signed with the secret of the deleted spike webhook.
const secret = readWebhook("signature.json").secret ?? "";
const holdedKey = "holded-webhook-key";
const moneiKey = "pk_test_webhook_key";
const invoiceId = "6b1ae08e8f2124474a0fda3b";
const paymentId = "a1b2c3d4e5f60718293a4b5c";

async function seedWebhookConnection() {
  const { connectionId } = await seedConnection({ holdedKey, moneiKey, webhook: { id: "6b1ae04e19f5b836f2041ec1", secret } });
  return connectionId;
}

function send(connectionId: string, { headers, body }: WebhookFixture) {
  return call("POST", `/api/webhooks/holded/${connectionId}`, { rawBody: body, headers, origin: undefined });
}

function sign(event: string, body: string): WebhookFixture {
  return {
    headers: {
      "x-holded-webhook-event": event,
      "x-holded-webhook-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body,
  };
}

/** An approved invoice row whose current payment is `paymentId`. */
async function seedInvoiceWithPayment(connectionId: string, id = invoiceId) {
  await invoices.upsertFromWebhook(connectionId, id, "SPK-2026-001");
  await invoices.setCurrentPayment(connectionId, id, paymentId);
}

function mockPayment(status: string, amount: number) {
  return nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(200, { id: paymentId, status, amount, currency: "EUR" });
}

function mockCancel(status = 200) {
  return nock(moneiApi)
    .post(`/v1/payments/${paymentId}/cancel`)
    .reply(status, status === 200 ? { id: paymentId, status: "CANCELED" } : { message: "The payment cannot be canceled" });
}

function mockInvoice(fixture: string, override: Record<string, unknown> = {}, id = invoiceId) {
  const { status, body } = readFixture(fixture);
  return holded(holdedKey).get(`/api/v2/invoices/${id}`).reply(status, { ...body, ...override });
}

// No scope is mocked unless a test expects the call: an unexpected Holded or MONEI call fails
// to connect and the route answers 503, not 200.

describe("approve", () => {
  it("creates the invoice row from invoice.approve with no language and no Holded call", async () => {
    const connectionId = await seedWebhookConnection();

    const response = await send(connectionId, readWebhook("invoice-approve.json"));

    expect(response.status).toBe(200);
    const row = await invoices.get(connectionId, invoiceId);
    expect(row?.documentNumber).toBe("SPK-2026-001");
    // The body's language is the account default (null here, "es" for an "en" invoice in an update).
    expect(row?.language).toBeUndefined();
  });

  it("writes nothing for invoice.update that arrives before invoice.approve", async () => {
    const connectionId = await seedWebhookConnection();

    const response = await send(connectionId, readWebhook("invoice-update-approved.json"));

    expect(response.status).toBe(200);
    expect(await invoices.get(connectionId, invoiceId)).toBeUndefined();
  });

  it("creates the invoice row from an invoice.create that is approved at creation", async () => {
    const connectionId = await seedWebhookConnection();
    const draft = JSON.parse(readWebhook("invoice-create-draft.json").body);
    const body = JSON.stringify({ ...draft, isDraft: false, documentNumber: "SPK-2026-003" });

    const response = await send(connectionId, sign("invoice.create", body));

    expect(response.status).toBe(200);
    expect((await invoices.get(connectionId, invoiceId))?.documentNumber).toBe("SPK-2026-003");
  });

  it("writes no row for a draft invoice.create, even one that carries a number", async () => {
    const connectionId = await seedWebhookConnection();
    const draft = JSON.parse(readWebhook("invoice-create-draft.json").body);
    const body = JSON.stringify({ ...draft, documentNumber: "SPK-2026-004" });

    const response = await send(connectionId, sign("invoice.create", body));

    expect(response.status).toBe(200);
    expect(await invoices.get(connectionId, invoiceId)).toBeUndefined();
  });
});

describe("stale payment cancel", () => {
  const update = () => readWebhook("invoice-update-approved.json");

  it("cancels the PENDING payment when the pending amount changed, and refreshes the cached read", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 123456);
    const reread = mockInvoice("invoice-partial.json");
    const cancel = mockCancel();

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(reread.isDone()).toBe(true);
    expect(cancel.isDone()).toBe(true);
    expect((await invoices.get(connectionId, invoiceId))?.holded).toMatchObject({
      pendingAmount: 100000,
      status: "partial",
    });
  });

  it("leaves the PENDING payment when the pending amount is the same", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 100000);
    const reread = mockInvoice("invoice-partial.json");

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(reread.isDone()).toBe(true);
  });

  it("cancels the PENDING payment of a cancelled invoice", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 100000);
    mockInvoice("invoice-partial.json", { status: "cancelled" });
    const cancel = mockCancel();

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(cancel.isDone()).toBe(true);
  });

  it("cancels the PENDING payment when the re-read finds the invoice deleted", async () => {
    const connectionId = await seedWebhookConnection();
    const deletedId = "6b1ae1cf6b62cc41020b400d";
    await seedInvoiceWithPayment(connectionId, deletedId);
    mockPayment("PENDING", 100000);
    mockInvoice("invoice-not-found.json", {}, deletedId);
    const cancel = mockCancel();

    const response = await send(connectionId, readWebhook("invoice-delete-draft.json"));

    expect(response.status).toBe(200);
    expect(cancel.isDone()).toBe(true);
  });

  it("answers 200 when MONEI refuses the cancel because the buyer is paying the old amount", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 123456);
    mockInvoice("invoice-partial.json");
    const cancel = mockCancel(400);

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(cancel.isDone()).toBe(true);
  });

  // A 429 says nothing about the payment: answering 200 would leave the old amount payable with no redelivery.
  it("answers 503 when MONEI rate-limits the cancel, so Holded delivers the event again", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 123456);
    mockInvoice("invoice-partial.json");
    const cancel = mockCancel(429);

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
    expect(cancel.isDone()).toBe(true);
  });

  it("makes no Holded call for an invoice without a current payment, and drops its cached read", async () => {
    const connectionId = await seedWebhookConnection();
    await invoices.upsertFromWebhook(connectionId, invoiceId, "SPK-2026-001");
    await invoices.setHoldedRead(connectionId, invoiceId, {
      invoice: { pendingAmount: 123456, currency: "EUR", status: "pending", draft: false },
      seenChanges: undefined,
    });

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    // The pay POST trusts the cache for 5 minutes; a changed invoice must not be paid at the old amount.
    expect((await invoices.get(connectionId, invoiceId))?.holded).toBeUndefined();
  });

  it("answers 200 with no Holded call to the update our booking fires while it holds the lock", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    const read = mockPayment("SUCCEEDED", 123456);
    const lock = await locks.take(connectionId, invoiceId);

    const response = await send(connectionId, readWebhook("invoice-update-after-payment.json"));

    expect(response.status).toBe(200);
    expect(read.isDone()).toBe(true);
    await lock?.release();
  });

  it("leaves the PENDING payment when the re-read gets a Holded 401", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 123456);
    const reread = mockInvoice("error-invalid-key.json");

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(reread.isDone()).toBe(true);
  });

  // A pay POST holds the invoice lock from its Holded read until it sets the current payment.
  // An update that lands in between must come again, so it sees the new payment.
  it("answers 503 to an update for an invoice with no current payment while a pay POST holds the lock", async () => {
    const connectionId = await seedWebhookConnection();
    await invoices.upsertFromWebhook(connectionId, invoiceId, "SPK-2026-001");
    const lock = await locks.take(connectionId, invoiceId);

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
    await lock?.release();
  });

  it("answers 503 to an update for a FAILED current payment while a pay POST holds the lock", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    const read = mockPayment("FAILED", 123456);
    const lock = await locks.take(connectionId, invoiceId);

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
    expect(read.isDone()).toBe(true);
    await lock?.release();
  });

  it("answers 200 to an update for a FAILED current payment when no pay POST holds the lock", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    const read = mockPayment("FAILED", 123456);

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(read.isDone()).toBe(true);
  });

  // MONEI deletes an unfinished payment 6 months after its creation; a 503 would make Holded
  // deliver every later edit of the invoice again and again.
  it("answers 200 to an update whose current payment MONEI no longer has", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    const read = nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(404, { message: "Not found" });

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    expect(read.isDone()).toBe(true);
  });

  it("answers 503 when a pay POST sets a new current payment between the row read and the lock", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    // The POST finishes (new payment set, lock released) while the webhook reads the old payment.
    nock(moneiApi)
      .get(`/v1/payments/${paymentId}`)
      .reply(async () => {
        await invoices.setCurrentPayment(connectionId, invoiceId, "b2c3d4e5f60718293a4b5c6d");
        return [200, { id: paymentId, status: "FAILED", amount: 123456, currency: "EUR" }];
      });

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
  });

  it("keeps a pay POST from caching a Holded read that an update arrived after", async () => {
    const connectionId = await seedWebhookConnection();
    await invoices.upsertFromWebhook(connectionId, invoiceId, "SPK-2026-001");
    const token = await payLinks.createPayToken({ connectionId, invoiceId });
    let webhookStatus: number | undefined;
    // Holded answers the POST's read, then the update lands before the POST writes the cache.
    holded(holdedKey)
      .get(`/api/v2/invoices/${invoiceId}`)
      .reply(async () => {
        webhookStatus = (await send(connectionId, update())).status;
        return [200, { ...readFixture("invoice-partial.json").body, status: "cancelled" }];
      });

    const response = await call("POST", `/api/pay/${token}`, {
      rawBody: "",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      origin: undefined,
    });

    // The POST does not act on the read either: "No disponible", so the buyer presses again.
    expect(response.status).toBe(503);
    expect(webhookStatus).toBe(503);
    expect((await invoices.get(connectionId, invoiceId))?.holded).toBeUndefined();
  });

  // A 503 would make Holded redeliver until it disables the webhook; the one alarm reads critical lines.
  it("answers 200 and logs critical when MONEI refuses the key on the payment read", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    const unauthorized = { status: "ERROR", statusCode: 401, message: "Unauthorized" };
    nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(401, unauthorized);
    nock(moneiApi).get("/v1/allowed-payment-methods").reply(401, unauthorized);
    const logs = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await send(connectionId, update());

    expect(response.status).toBe(200);
    const levels = logs.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { level: string; event: string })
      .filter(({ event }) => event === "stale_payment_check_failed")
      .map(({ level }) => level);
    expect(levels).toEqual(["critical"]);
  });

  // MONEI's authorizer also answers 401 when its account read fails: a 200 would leave the old
  // amount payable with no redelivery.
  it("answers 503 when MONEI refuses the key once and accepts it on the check", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(401, { status: "ERROR", statusCode: 401, message: "Unauthorized" });
    mockAllowed("acct-holded-webhook");

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
  });

  // The old key stays revoked; only the key stored now can cancel the old amount on a redelivery.
  it("answers 503 when the merchant replaces the refused MONEI key during the event", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    const newKey = "pk_test_replacement_key";
    const unauthorized = { status: "ERROR", statusCode: 401, message: "Unauthorized" };
    nock(moneiApi)
      .get(`/v1/payments/${paymentId}`)
      .reply(async () => {
        await connections.update(connectionId, { moneiKey: await secrets.encrypt(newKey) });
        return [401, unauthorized];
      });
    nock(moneiApi).matchHeader("authorization", moneiKey).get("/v1/allowed-payment-methods").reply(401, unauthorized);
    nock(moneiApi)
      .matchHeader("authorization", newKey)
      .get("/v1/allowed-payment-methods")
      .reply(200, { accountId: "acct-holded-webhook", livemode: false, paymentMethods: ["card"] });

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
  });

  it("answers 503 while the invoice lock is held", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 123456);
    const lock = await locks.take(connectionId, invoiceId);

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
    await lock?.release();
  });

  it("answers 503 when the Holded re-read gets a 503, so Holded delivers the event again", async () => {
    const connectionId = await seedWebhookConnection();
    await seedInvoiceWithPayment(connectionId);
    mockPayment("PENDING", 123456);
    holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).reply(503, { message: "Service Unavailable" });

    const response = await send(connectionId, update());

    expect(response.status).toBe(503);
  });
});

describe("authentication", () => {
  // After a failed webhook step the connection has no secret; decrypting nothing must not answer 500.
  it("answers 401 to a signed event for a connection with no stored webhook secret and writes nothing", async () => {
    const { connectionId } = await seedConnection({ holdedKey, moneiKey });

    const response = await send(connectionId, readWebhook("invoice-approve.json"));

    expect(response.status).toBe(401);
    expect(await invoices.get(connectionId, invoiceId)).toBeUndefined();
  });

  it("answers 401 to a bad signature and writes nothing", async () => {
    const connectionId = await seedWebhookConnection();
    const { headers, body } = readWebhook("invoice-approve.json");
    const forged = { body, headers: { ...headers, "x-holded-webhook-signature": `sha256=${"0".repeat(64)}` } };

    const response = await send(connectionId, forged);

    expect(response.status).toBe(401);
    expect(await invoices.get(connectionId, invoiceId)).toBeUndefined();
  });

  it("answers 404 for a disconnected connection", async () => {
    const connectionId = await seedWebhookConnection();
    await connections.disconnect(connectionId);

    const response = await send(connectionId, readWebhook("invoice-approve.json"));

    expect(response.status).toBe(404);
    expect(await invoices.get(connectionId, invoiceId)).toBeUndefined();
  });

  it("answers 404 for an unknown connection", async () => {
    const response = await send(randomUUID(), readWebhook("invoice-approve.json"));

    expect(response.status).toBe(404);
  });
});
