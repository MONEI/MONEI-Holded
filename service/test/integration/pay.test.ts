import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { createPayLinks } from "../../src/payLink.ts";
import { holded, moneiApi, publicBaseUrl, readFixture } from "./apiServer.ts";
import {
  buildPayment,
  holdedKey,
  invoiceId,
  mockBookingPost,
  mockInvoice,
  mockPayment,
  now,
  paymentId,
  recordOtherHoldedCalls,
  usePaidInvoice,
} from "./paidInvoice.ts";

const { table, call, secrets, invoices, payments, bookings, connections, seedPaidInvoice, readLogLevels } = usePaidInvoice();
const payLinks = createPayLinks(secrets);

/** `contact_id` of `invoice-approved-fr.json`. */
const contactId = "6b1ae0728ac4976d5d01e0f4";
const newPaymentId = "b1c2d3e4f5a60718293a4b5c6d7e8f9012345678";
const redirectUrl = `https://secure.monei.com/payments/${newPaymentId}`;

async function seedPayLink() {
  const seeded = await seedPaidInvoice();
  const token = await payLinks.createPayToken({ connectionId: seeded.connectionId, invoiceId });
  return { ...seeded, token };
}

function openPage(token: string, { query = "", acceptLanguage }: { query?: string; acceptLanguage?: string } = {}) {
  return call("GET", `/api/pay/${token}${query}`, {
    origin: undefined,
    headers: acceptLanguage ? { "accept-language": acceptLanguage } : {},
  });
}

/** What the "Pagar" form sends: urlencoded, no Origin. */
function pressPay(token: string) {
  return call("POST", `/api/pay/${token}`, {
    rawBody: "",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    origin: undefined,
  });
}

/** One Holded read of the invoice: 121.00 EUR pending, in `language`. */
function mockHoldedInvoice(override: Record<string, unknown> = {}) {
  const { body } = readFixture("invoice-approved-fr.json");
  return holded(holdedKey)
    .get(`/api/v2/invoices/${invoiceId}`)
    .reply(200, { ...body, language: "es", ...override });
}

function mockContact(override: Record<string, unknown> = {}) {
  const { body } = readFixture("contact.json");
  return holded(holdedKey).get(`/api/v2/contacts/${contactId}`).reply(200, { ...body, ...override });
}

function mockGetPayment(id: string, payment: Record<string, unknown>) {
  return nock(moneiApi).get(`/v1/payments/${id}`).reply(200, { id, currency: "EUR", ...payment });
}

/** One accepted create; its JSON bodies are pushed to the returned list. */
function mockCreate({ id = newPaymentId, url = redirectUrl } = {}) {
  const bodies: Record<string, unknown>[] = [];
  nock(moneiApi)
    .post("/v1/payments", (body) => {
      bodies.push(body);
      return true;
    })
    .reply(200, { id, status: "PENDING", amount: 12100, nextAction: { type: "CONFIRM", redirectUrl: url } });
  return bodies;
}

function mockCancel(id: string, status = 200) {
  return nock(moneiApi)
    .post(`/v1/payments/${id}/cancel`)
    .reply(
      status,
      status === 200 ? { id, status: "CANCELED" } : { status: "ERROR", statusCode: status, message: "The payment cannot be canceled" },
    );
}

async function seedCurrentPayment(connectionId: string, id = paymentId) {
  await invoices.setCurrentPayment(connectionId, invoiceId, id);
}

async function seedHoldedRead(connectionId: string, language?: string) {
  await invoices.setHoldedRead(connectionId, invoiceId, {
    invoice: { pendingAmount: 12100, currency: "EUR", status: "pending", draft: false, language },
    seenChanges: undefined,
  });
}

describe("GET", () => {
  it("renders the pay form from our row in the invoice language a POST stored, with no MONEI or Holded call", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedHoldedRead(connectionId, "en");

    const response = await openPage(token, { acceptLanguage: "fr" });

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<title>Invoice F-2026-001</title>");
    expect(html).toContain(`<form method="post" action="${publicBaseUrl}/api/pay/${token}">`);
    expect(html).toContain(">Pay</button>");
  });

  it("follows Accept-Language before any POST has read the invoice", async () => {
    const { token } = await seedPayLink();

    const html = await (await openPage(token, { acceptLanguage: "fr" })).text();

    expect(html).toContain(">Payer</button>");
  });

  it("renders a bad token as an invalid link in the Accept-Language choice", async () => {
    const response = await openPage("not-a-token", { acceptLanguage: "fr" });

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Lien non valide");
  });

  it("escapes the invoice number", async () => {
    const { connectionId, token } = await seedPayLink();
    await invoices.upsertFromWebhook(connectionId, invoiceId, '<script>alert("x")</script>');

    const html = await (await openPage(token)).text();

    expect(html).toContain("Factura &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });
});

describe("POST", () => {
  it("creates the payment of the first press and redirects to it in the invoice language", async () => {
    const { connectionId, token } = await seedPayLink();
    mockHoldedInvoice({ language: "en" });
    mockContact();
    const created = mockCreate({ url: `${redirectUrl}?ref=1` });

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${redirectUrl}?ref=1&locale=en`);
    const payUrl = `${publicBaseUrl}/api/pay/${token}`;
    expect(created).toEqual([
      {
        amount: 12100,
        currency: "EUR",
        orderId: invoiceId,
        description: "Invoice F-2026-001",
        autoRecover: false,
        callbackUrl: `${publicBaseUrl}/api/callbacks/monei/${connectionId}`,
        completeUrl: `${payUrl}?return=1`,
        failUrl: payUrl,
        cancelUrl: payUrl,
        customer: { email: "buyer@example.com", name: "Fixture Contact" },
      },
    ]);
    expect(await payments.get(connectionId, newPaymentId)).toMatchObject({ invoiceId });
    const row = await invoices.get(connectionId, invoiceId);
    expect(row?.paymentId).toBe(newPaymentId);
    // Later pages, and GETs, follow the invoice language this read stored.
    expect(row?.language).toBe("en");
  });

  it.each([
    [{ email: "not-an-email" }, { name: "Fixture Contact" }],
    [{ name: "Ana <ana@example.com>" }, { email: "buyer@example.com" }],
  ])("leaves out a contact field MONEI would refuse: %o", async (contact, customer) => {
    const { token } = await seedPayLink();
    mockHoldedInvoice();
    mockContact(contact);
    const created = mockCreate();

    await pressPay(token);

    expect(created[0]?.customer).toEqual(customer);
  });

  // A merchant can delete the contact of an approved invoice; the contact is optional.
  it("creates the payment with no customer when Holded no longer has the contact", async () => {
    const { token } = await seedPayLink();
    mockHoldedInvoice();
    const { status, body } = readFixture("invoice-not-found.json");
    holded(holdedKey).get(`/api/v2/contacts/${contactId}`).reply(status, body);
    const created = mockCreate();

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect(created).toHaveLength(1);
    expect(created[0]).not.toHaveProperty("customer");
  });

  it("shows not available and creates nothing when the contact read gets a Holded 503", async () => {
    const { token } = await seedPayLink();
    mockHoldedInvoice();
    holded(holdedKey).get(`/api/v2/contacts/${contactId}`).reply(503, { message: "Service Unavailable" });
    const created = mockCreate();

    const response = await pressPay(token);

    expect(response.status).toBe(503);
    expect(created).toEqual([]);
  });

  it("cancels the PENDING payment of a cancelled invoice and creates nothing", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockGetPayment(paymentId, { status: "PENDING", amount: 12100 });
    mockHoldedInvoice({ status: "cancelled" });
    const cancel = mockCancel(paymentId);
    const created = mockCreate();

    const response = await pressPay(token);

    expect(await response.text()).toContain("Nada pendiente");
    expect(cancel.isDone()).toBe(true);
    expect(created).toEqual([]);
  });

  // The Holded webhook cancels this payment too; a missing webhook must not leave it payable.
  it("cancels the PENDING payment of an invoice that is no longer in EUR and asks the buyer to contact the merchant", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockGetPayment(paymentId, { status: "PENDING", amount: 12100 });
    mockHoldedInvoice({ currency: "USD" });
    const cancel = mockCancel(paymentId);
    const created = mockCreate();

    const response = await pressPay(token);

    expect(await response.text()).toContain("Contacta con el comercio");
    expect(cancel.isDone()).toBe(true);
    expect(created).toEqual([]);
  });

  it("drops the cached Holded read when it books the payment, so the next press reads Holded again", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockBookingPost();

    await pressPay(token);

    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
    expect((await invoices.get(connectionId, invoiceId))?.holded).toBeUndefined();
  });

  it("reuses the PENDING payment within 5 minutes with no Holded call and no create", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId, "en");
    mockGetPayment(paymentId, { status: "PENDING", amount: 12100, nextAction: { type: "CONFIRM", redirectUrl } });
    const holdedCalls = recordOtherHoldedCalls();

    const response = await pressPay(token);

    expect(response.headers.get("location")).toBe(`${redirectUrl}?locale=en`);
    expect(holdedCalls).toEqual([]);
  });

  it("shows payment in progress for a PENDING payment whose next action points back at our completeUrl", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId);
    mockGetPayment(paymentId, {
      status: "PENDING",
      amount: 12100,
      nextAction: { type: "COMPLETE", redirectUrl: `${publicBaseUrl}/api/pay/${token}?return=1` },
    });

    const response = await pressPay(token);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Pago en curso");
  });

  it("creates a new payment from the cached amount after a FAILED one, with no Holded call", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId);
    mockGetPayment(paymentId, { status: "FAILED", amount: 12100 });
    const created = mockCreate();
    const holdedCalls = recordOtherHoldedCalls();

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect(created[0]).toMatchObject({ amount: 12100 });
    // A cached read has no contact.
    expect(created[0]).not.toHaveProperty("customer");
    expect(holdedCalls).toEqual([]);
    expect((await invoices.get(connectionId, invoiceId))?.paymentId).toBe(newPaymentId);
  });

  // MONEI deletes an unfinished payment 6 months after its creation.
  it("creates a new payment when MONEI no longer has the current one", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId);
    nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(404, { message: "Not found" });
    mockCreate();

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect((await invoices.get(connectionId, invoiceId))?.paymentId).toBe(newPaymentId);
  });

  // The link is shared: another press must not enter a card or Bizum challenge that someone is
  // answering; MONEI expires it about 15 minutes later. Other methods keep it up to 7 days.
  it.each([
    ["shows payment in progress for a card payment", "card", "CHALLENGE", 200],
    ["shows payment in progress for a card payment in the 3DS method step", "card", "FRICTIONLESS_CHALLENGE", 200],
    ["shows payment in progress for a native Bizum payment", "bizum", "BIZUM_CHALLENGE", 200],
    ["redirects for a PayPal payment", "paypal", "CHALLENGE", 303],
  ])("in a challenge, %s", async (_case, method, type, status) => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId);
    mockGetPayment(paymentId, {
      status: "PENDING",
      amount: 12100,
      paymentMethod: { method },
      nextAction: { type, redirectUrl: `https://secure.monei.com/payments/${paymentId}/challenge` },
    });

    const response = await pressPay(token);

    expect(response.status).toBe(status);
  });

  it("reads Holded once after 5 minutes and refreshes the cached read", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await seedHoldedRead(connectionId);
    vi.setSystemTime(now + 5 * 60_000);
    mockGetPayment(paymentId, { status: "PENDING", amount: 12100, nextAction: { type: "CONFIRM", redirectUrl } });
    const read = mockHoldedInvoice();

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect(read.isDone()).toBe(true);
    expect((await invoices.get(connectionId, invoiceId))?.holded?.readAt).toBe(now + 5 * 60_000);
  });

  it("cancels the old payment before it creates one for a changed amount", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockGetPayment(paymentId, { status: "PENDING", amount: 10000 });
    mockHoldedInvoice();
    mockContact();
    const calls: string[] = [];
    nock(moneiApi)
      .post(`/v1/payments/${paymentId}/cancel`)
      .reply(() => {
        calls.push("cancel");
        return [200, { id: paymentId, status: "CANCELED" }];
      })
      .post("/v1/payments")
      .reply(() => {
        calls.push("create");
        return [200, { id: newPaymentId, status: "PENDING", amount: 12100, nextAction: { redirectUrl } }];
      });

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect(calls).toEqual(["cancel", "create"]);
  });

  it("shows payment in progress when MONEI refuses the cancel and the payment is still PENDING", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockGetPayment(paymentId, { status: "PENDING", amount: 10000 });
    mockHoldedInvoice();
    const cancel = mockCancel(paymentId, 400);
    mockGetPayment(paymentId, { status: "PENDING", amount: 10000 });
    const created = mockCreate();

    const response = await pressPay(token);

    expect(await response.text()).toContain("Pago en curso");
    expect(cancel.isDone()).toBe(true);
    expect(created).toEqual([]);
  });

  it("creates a new payment when MONEI refuses the cancel because the payment just expired", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockGetPayment(paymentId, { status: "PENDING", amount: 10000 });
    mockHoldedInvoice();
    mockCancel(paymentId, 400);
    mockGetPayment(paymentId, { status: "EXPIRED", amount: 10000 });
    mockContact();
    const created = mockCreate();

    const response = await pressPay(token);

    expect(response.status).toBe(303);
    expect(created).toHaveLength(1);
  });

  it("answers a create 400 for an orderId MONEI already has paid with contact the merchant", async () => {
    const { token } = await seedPayLink();
    mockHoldedInvoice();
    mockContact();
    const message = `The order "${invoiceId}" has already been paid`;
    nock(moneiApi).post("/v1/payments").reply(400, { status: "ERROR", statusCode: 400, message });

    expect(await (await pressPay(token)).text()).toContain("Contacta con el comercio");
  });

  it("answers a create 400 for an orderId whose other payment is confirming with payment in progress", async () => {
    const { token } = await seedPayLink();
    mockHoldedInvoice();
    mockContact();
    const message = `The order "${invoiceId}" is pending processing`;
    nock(moneiApi).post("/v1/payments").reply(400, { status: "ERROR", statusCode: 400, message });

    expect(await (await pressPay(token)).text()).toContain("Pago en curso");
    expect(readLogLevels("pay_create_refused")).toEqual([]);
  });

  it("answers another create 400 with not available and logs MONEI's refusal", async () => {
    const { token } = await seedPayLink();
    mockHoldedInvoice();
    mockContact();
    const message = 'Invalid email address at "customer.email"';
    nock(moneiApi).post("/v1/payments").reply(400, { status: "ERROR", statusCode: 400, message });

    expect(await (await pressPay(token)).text()).toContain("No disponible");
    expect(readLogLevels("pay_create_refused")).toEqual(["error"]);
  });

  it("shows not available when MONEI refuses the key", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(401, { message: "Unauthorized" });

    const response = await pressPay(token);

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("No disponible");
    // The one alarm reads critical lines only.
    expect(readLogLevels("pay_failed")).toEqual(["critical"]);
  });

  it("shows not available when Holded answers 503", async () => {
    const { token } = await seedPayLink();
    const read = holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).reply(503, { message: "Service Unavailable" });

    expect(await (await pressPay(token)).text()).toContain("No disponible");
    expect(read.isDone()).toBe(true);
    // A Holded outage is not ours: no alarm.
    expect(readLogLevels("pay_failed")).toEqual(["warning"]);
  });

  it("cancels the PENDING payment and shows nothing pending when Holded no longer has the invoice", async () => {
    const { connectionId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockGetPayment(paymentId, { status: "PENDING", amount: 12100 });
    const { status, body } = readFixture("invoice-not-found.json");
    holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).reply(status, body);
    const cancel = mockCancel(paymentId);

    const response = await pressPay(token);

    expect(await response.text()).toContain("Nada pendiente");
    expect(cancel.isDone()).toBe(true);
  });

  // The Holded webhook answers 503 while this press holds the lock; a redirect would let the
  // buyer pay the old amount before Holded redelivers the change.
  it("creates nothing when a Holded change event arrives during the Holded read", async () => {
    const { connectionId, token } = await seedPayLink();
    const { body } = readFixture("invoice-approved-fr.json");
    holded(holdedKey)
      .get(`/api/v2/invoices/${invoiceId}`)
      .reply(async () => {
        await invoices.dropHoldedRead(connectionId, invoiceId);
        return [200, { ...body, language: "es" }];
      });
    mockContact();
    const created = mockCreate();

    const response = await pressPay(token);

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("No disponible");
    expect(created).toHaveLength(0);
  });

  it("keeps the new payment for the webhook redelivery but does not redirect when a change event arrives during the create", async () => {
    const { connectionId, token } = await seedPayLink();
    mockHoldedInvoice();
    mockContact();
    nock(moneiApi)
      .post("/v1/payments")
      .reply(async () => {
        await invoices.dropHoldedRead(connectionId, invoiceId);
        return [200, { id: newPaymentId, status: "PENDING", amount: 12100, nextAction: { type: "CONFIRM", redirectUrl } }];
      });

    const response = await pressPay(token);

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("No disponible");
    expect((await invoices.get(connectionId, invoiceId))?.paymentId).toBe(newPaymentId);
  });

  // The webhook got 503 because this press still held the lock; a redirect sent after its change
  // would let the buyer pay the old amount before Holded redelivers the event.
  it("does not redirect when a change event arrives while the press releases the lock", async () => {
    const { connectionId, token } = await seedPayLink();
    mockHoldedInvoice();
    mockContact();
    mockCreate();
    const documentClient = table.getDocumentClient();
    const lockKey = `LOCK#${connectionId}#${invoiceId}`;
    let hasFired = false;
    documentClient.middlewareStack.add(
      (next, context) => async (args) => {
        if (!hasFired && context.commandName === "DeleteItemCommand" && JSON.stringify(args.input).includes(lockKey)) {
          hasFired = true;
          await invoices.dropHoldedRead(connectionId, invoiceId);
        }
        return next(args);
      },
      { step: "initialize", name: "changeBeforeLockRelease" },
    );

    let response: Response;
    try {
      response = await pressPay(token);
    } finally {
      documentClient.middlewareStack.remove("changeBeforeLockRelease");
    }

    expect(hasFired).toBe(true);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("No disponible");
    expect((await invoices.get(connectionId, invoiceId))?.paymentId).toBe(newPaymentId);
  });

  it("creates one payment for two parallel presses", async () => {
    const { token } = await seedPayLink();
    // The slow read keeps the first press inside the lock while the second arrives.
    const { body } = readFixture("invoice-approved-fr.json");
    holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).delay(500).reply(200, { ...body, language: "es" });
    mockContact();
    const created = mockCreate();

    const responses = await Promise.all([pressPay(token), pressPay(token)]);

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 303]);
    expect(created).toHaveLength(1);
  });

  it("books a SUCCEEDED, unbooked payment once, then thanks the buyer", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const posts = mockBookingPost();

    const response = await pressPay(token);

    expect(await response.text()).toContain("Gracias");
    expect(posts).toHaveLength(1);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
  });

  it("thanks the buyer with no Holded call for a SUCCEEDED payment whose booking failed", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: now });
    await bookings.markFailed(connectionId, paymentId, 403);
    mockPayment(buildPayment(moneiAccountId));
    const holdedCalls = recordOtherHoldedCalls();

    expect(await (await pressPay(token)).text()).toContain("Gracias");
    expect(holdedCalls).toEqual([]);
  });

  it("shows an invalid link and creates nothing on a disconnected connection", async () => {
    const { connectionId, token } = await seedPayLink();
    await connections.disconnect(connectionId);

    const response = await pressPay(token);

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Enlace no válido");
  });
});

describe("return=1", () => {
  it("books a SUCCEEDED, unbooked payment once and thanks the buyer", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const posts = mockBookingPost();

    const response = await openPage(token, { query: "?return=1" });

    expect(await response.text()).toContain("Gracias");
    expect(posts).toHaveLength(1);
  });

  it("thanks the buyer with no Holded call when the booking failed", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: now });
    await bookings.markFailed(connectionId, paymentId, 403);
    mockPayment(buildPayment(moneiAccountId));
    const holdedCalls = recordOtherHoldedCalls();

    expect(await (await openPage(token, { query: "?return=1" })).text()).toContain("Gracias");
    expect(holdedCalls).toEqual([]);
  });

  it("shows payment in progress with no Holded call for PENDING_PROCESSING", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    mockPayment(buildPayment(moneiAccountId, { status: "PENDING_PROCESSING" }));
    const holdedCalls = recordOtherHoldedCalls();

    expect(await (await openPage(token, { query: "?return=1" })).text()).toContain("Pago en curso");
    expect(holdedCalls).toEqual([]);
  });

  it("thanks the buyer on a disconnected connection", async () => {
    const { connectionId, moneiAccountId, token } = await seedPayLink();
    await seedCurrentPayment(connectionId);
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: now });
    await bookings.markBooked(connectionId, paymentId);
    await connections.disconnect(connectionId);
    mockPayment(buildPayment(moneiAccountId));

    expect(await (await openPage(token, { query: "?return=1" })).text()).toContain("Gracias");
  });
});
