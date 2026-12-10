import nock from "nock";
import { afterEach, beforeEach, vi } from "vitest";
import { createBookings } from "../../src/db/bookings.ts";
import { createPayments } from "../../src/db/payments.ts";
import { holded, holdedApi, moneiApi, readFixture, useApiServer } from "./apiServer.ts";

export const holdedKey = "holded-booking-key";
export const moneiKey = "pk_test_booking_key";
export const paymentId = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
/** `invoice-approved-fr.json`: approved, EUR, 121.00 pending, no payments yet. */
export const invoiceId = "6b1ae180e4b5de4de4028daa";
/** 2026-12-10T22:00:00Z, 23:00 in Madrid. */
export const createdAt = 1796940000;
/** 2026-12-10T23:30:00Z, already 2026-12-11 in Madrid. */
export const updatedAt = 1796945400;
/** The frozen clock of every test. */
export const now = Date.UTC(2026, 11, 10, 23, 40);

/** The API server with an approved invoice row and a payment this connection made. */
export function usePaidInvoice() {
  const server = useApiServer();
  const bookings = createBookings(server.table);
  const payments = createPayments(server.table);

  // Only Date: the request deadline needs real timers.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function seedPaidInvoice({ isLive = false } = {}) {
    const seeded = await server.seedConnection({
      holdedKey,
      moneiKey: isLive ? "pk_live_booking_key" : moneiKey,
      mode: isLive ? "live" : "test",
    });
    await server.invoices.upsertFromWebhook(seeded.connectionId, invoiceId, "F-2026-001");
    await payments.record(seeded.connectionId, paymentId, invoiceId);
    return seeded;
  }

  function sendCallback(connectionId: string, id = paymentId) {
    // MONEI posts the payment; only its id is read.
    return server.call("POST", `/api/callbacks/monei/${connectionId}`, {
      body: { id, status: "SUCCEEDED" },
      origin: undefined,
    });
  }

  /** Levels of the JSON log lines that `event` wrote (warning, error and critical share stderr). */
  function readLogLevels(event: string) {
    return vi
      .mocked(console.error)
      .mock.calls.map(([line]) => JSON.parse(String(line)) as { level: string; event: string })
      .filter((entry) => entry.event === event)
      .map(({ level }) => level);
  }

  return { ...server, bookings, payments, seedPaidInvoice, sendCallback, readLogLevels };
}

export function buildPayment(moneiAccountId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: paymentId,
    amount: 12100,
    currency: "EUR",
    orderId: invoiceId,
    accountId: moneiAccountId,
    livemode: false,
    status: "SUCCEEDED",
    paymentMethod: { method: "card" },
    createdAt,
    updatedAt,
    ...overrides,
  };
}

/** Every MONEI read of the payment gets `payment` (the callback and the booking both read it). */
export function mockPayment(payment: Record<string, unknown>) {
  return nock(moneiApi).persist().get(`/v1/payments/${paymentId}`).reply(200, payment);
}

/** One Holded read of the invoice, with these `payments_detail` entries. */
export function mockInvoice(paymentsDetail: { id: string; amount: string }[] = []) {
  const { body } = readFixture("invoice-approved-fr.json");
  return holded(holdedKey)
    .get(`/api/v2/invoices/${invoiceId}`)
    .reply(200, {
      ...body,
      payments_detail: paymentsDetail.map((entry) => ({ ...entry, date: "2026-12-10", bank_id: "" })),
    });
}

/** One accepted booking POST; its JSON bodies are pushed to the returned list. */
export function mockBookingPost() {
  const bodies: unknown[] = [];
  holded(holdedKey)
    .post(`/api/v2/invoices/${invoiceId}/payments`, (body) => {
      bodies.push(body);
      return true;
    })
    .reply(201, readFixture("invoice-payment-created.json").body);
  return bodies;
}

/**
 * Records every Holded call no earlier mock took (and fails it with 500). Register it last: the
 * callback answers 200 whatever Holded does, so only this list shows a stray call.
 */
export function recordOtherHoldedCalls() {
  const calls: string[] = [];
  nock(holdedApi)
    .persist()
    .get(/.*/)
    .reply((uri: string) => {
      calls.push(`GET ${uri}`);
      return [500, {}];
    })
    .post(/.*/)
    .reply((uri: string) => {
      calls.push(`POST ${uri}`);
      return [500, {}];
    });
  return calls;
}
