import { randomUUID } from "node:crypto";
import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { bookPayment } from "../../src/booking/book.ts";
import { createLocks } from "../../src/db/locks.ts";
import { Deadline } from "../../src/deadline.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { holded, moneiApi, readFixture, testEnv } from "./apiServer.ts";
import {
  buildPayment,
  createdAt,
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

const {
  table,
  call,
  connections,
  invoices,
  bookings,
  buildCookie,
  seedConnection,
  seedPaidInvoice,
  sendCallback,
  readLogLevels,
} = usePaidInvoice();
const locks = createLocks(table);

const minute = 60_000;
const hour = 60 * minute;

function mockFailingPost(status: number, headers?: Record<string, string>) {
  return holded(holdedKey).post(`/api/v2/invoices/${invoiceId}/payments`).reply(status, {}, headers);
}

describe("booking POST", () => {
  it("books a SUCCEEDED payment on the Madrid day of updatedAt, with the connection's treasury", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await connections.update(connectionId, { treasuryId: "6b1b000000000000000000aa" });
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const bodies = mockBookingPost();

    const response = await sendCallback(connectionId);

    expect(response.status).toBe(200);
    // createdAt is 2026-12-10 in Madrid; the success time (updatedAt) is 2026-12-11 there.
    expect(bodies).toEqual([
      {
        amount: "121.00",
        currency: "EUR",
        date: "2026-12-11",
        description: `MONEI TEST ${paymentId} · card`,
        treasury_id: "6b1b000000000000000000aa",
      },
    ]);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
  });

  it("books a live payment with a description without TEST", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice({ isLive: true });
    mockPayment(buildPayment(moneiAccountId, { livemode: true }));
    mockInvoice();
    const bodies = mockBookingPost();

    await sendCallback(connectionId);

    expect(bodies).toEqual([expect.objectContaining({ description: `MONEI ${paymentId} · card` })]);
  });

  it("books a payment first seen as PAID_OUT on the Madrid day of createdAt", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    // updatedAt of a payout is the payout time, 2026-12-11T14:40:00Z.
    mockPayment(buildPayment(moneiAccountId, { status: "PAID_OUT", updatedAt: 1797000000 }));
    mockInvoice();
    const bodies = mockBookingPost();

    await sendCallback(connectionId);

    expect(bodies).toEqual([expect.objectContaining({ date: "2026-12-10" })]);
  });

  it("books the original amount of a PARTIALLY_REFUNDED payment", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId, { status: "PARTIALLY_REFUNDED", refundedAmount: 2100 }));
    mockInvoice();
    const bodies = mockBookingPost();

    await sendCallback(connectionId);

    expect(bodies).toEqual([expect.objectContaining({ amount: "121.00" })]);
  });

  it("makes one Holded POST when the same callback comes twice", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const bodies = mockBookingPost();
    const otherCalls = recordOtherHoldedCalls();

    await sendCallback(connectionId);
    const second = await sendCallback(connectionId);

    expect(second.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(otherCalls).toEqual([]);
  });

  it("books a payment the buyer made before the invoice got a newer payment", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await invoices.setCurrentPayment(connectionId, invoiceId, "ffffffffffffffffffffffffffffffffffffffff");
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockBookingPost();

    await sendCallback(connectionId);

    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
  });

  it("still books for a disconnected connection", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await connections.disconnect(connectionId);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockBookingPost();

    const response = await sendCallback(connectionId);

    expect(response.status).toBe(200);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
  });
});

describe("ignored callbacks", () => {
  it.each([
    ["the payment is gone (fetch 404)", 404, {}],
    ["the payment belongs to another MONEI account", 200, { accountId: "acct-other" }],
    ["a live payment reaches a test connection", 200, { livemode: true }],
    ["its orderId names no invoice row of this connection", 200, { orderId: "6b1affffffffffffffffffff" }],
    // The callback body says SUCCEEDED; only the fetched status counts.
    ["the fetched payment is still PENDING", 200, { status: "PENDING" }],
  ])("answers 204 and books nothing when %s", async (_case, status, overrides) => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    nock(moneiApi)
      .get(`/v1/payments/${paymentId}`)
      .reply(status, status === 200 ? buildPayment(moneiAccountId, overrides) : { message: "Not found" });

    const response = await sendCallback(connectionId);

    expect(response.status).toBe(204);
    expect(await bookings.get(connectionId, paymentId)).toBeUndefined();
  });

  it("answers 401 with no MONEI fetch for a payment this connection did not make", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    const fetch = nock(moneiApi).get("/v1/payments/forged-id").reply(200, buildPayment(moneiAccountId));

    const response = await sendCallback(connectionId, "forged-id");

    expect(response.status).toBe(401);
    expect(fetch.isDone()).toBe(false);
  });

  // The URL names the connection: another merchant's payment must not unlock a fetch with this key.
  it("answers 401 with no MONEI fetch for a payment another connection made", async () => {
    await seedPaidInvoice();
    const other = await seedConnection();
    const fetch = nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(200, buildPayment(other.moneiAccountId));

    const response = await sendCallback(other.connectionId);

    expect(response.status).toBe(401);
    expect(fetch.isDone()).toBe(false);
  });

  it("answers 204 with no MONEI fetch for an unknown connection", async () => {
    const fetch = nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(200, buildPayment("acct-x"));

    const response = await sendCallback(randomUUID());

    expect(response.status).toBe(204);
    expect(fetch.isDone()).toBe(false);
  });
});

describe("MONEI fetch failures", () => {
  it.each([
    ["a 500", "warning", 500, false],
    ["a 401 for an active connection", "critical", 401, false],
    // That merchant was told to revoke the old key.
    ["a 401 for a disconnected connection", "warning", 401, true],
  ])("answers 502 to %s, so MONEI retries, and logs at %s", async (_case, level, status, isDisconnected) => {
    const { connectionId } = await seedPaidInvoice();
    if (isDisconnected) await connections.disconnect(connectionId);
    nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(status, { message: "Failed" });

    const response = await sendCallback(connectionId);

    expect(response.status).toBe(502);
    expect(readLogLevels("callback_payment_fetch_failed")).toEqual([level]);
  });
});

describe("booking marker", () => {
  it("leaves the marker for later while the invoice lock is held", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId));
    const lock = await locks.take(connectionId, invoiceId);
    const otherCalls = recordOtherHoldedCalls();

    const response = await sendCallback(connectionId);
    await lock?.release();

    expect(response.status).toBe(200);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("toBook");
    expect(otherCalls).toEqual([]);

    nock.cleanAll();
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const bodies = mockBookingPost();
    const ctx = createAppContext(testEnv, table);
    const connection = await connections.get(connectionId);
    if (!connection) throw new Error("Connection missing");
    await bookPayment(ctx, { connection, paymentId, deadline: new Deadline(20_000) });

    expect(bodies).toHaveLength(1);
  });

  // Else the dashboard says "Not paid yet" while MONEI refuses a new payment for the invoice.
  it("records a payment refunded before its first callback as skipped, with no Holded call", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId, { status: "REFUNDED" }));
    const otherCalls = recordOtherHoldedCalls();

    await sendCallback(connectionId);

    expect((await bookings.get(connectionId, paymentId))?.state).toBe("skipped");
    expect(otherCalls).toEqual([]);
  });

  it("leaves a failed booking failed when the payment is refunded", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 });
    await bookings.markFailed(connectionId, paymentId, 403);
    mockPayment(buildPayment(moneiAccountId, { status: "REFUNDED" }));

    await sendCallback(connectionId);

    expect((await bookings.get(connectionId, paymentId))?.state).toBe("failed");
  });

  it("leaves a failed booking failed on a replayed callback, with no Holded call", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 });
    await bookings.markFailed(connectionId, paymentId, 403);
    mockPayment(buildPayment(moneiAccountId));
    const otherCalls = recordOtherHoldedCalls();

    const response = await sendCallback(connectionId);

    expect(response.status).toBe(200);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("failed");
    expect(otherCalls).toEqual([]);
  });

  it("does not skip the backoff of a waiting booking on a replayed callback", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 });
    await bookings.markRetry(connectionId, paymentId, now + 15 * minute, { spendAttempt: true });
    mockPayment(buildPayment(moneiAccountId));
    const otherCalls = recordOtherHoldedCalls();

    await sendCallback(connectionId);

    expect(otherCalls).toEqual([]);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ attempts: 1, nextAttemptAt: now + 15 * minute });
  });
});

describe("Holded failures through the callback", () => {
  it("keeps a retryable failure as toBook, due 15 minutes later", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockFailingPost(503);

    const response = await sendCallback(connectionId);

    expect(response.status).toBe(200);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({
      state: "toBook",
      attempts: 1,
      nextAttemptAt: now + 15 * minute,
    });
  });

  it("doubles the wait per spent attempt, up to 6 h", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 });
    for (let attempt = 1; attempt <= 5; attempt++) {
      await bookings.markRetry(connectionId, paymentId, now, { spendAttempt: true });
    }
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockFailingPost(503);

    await sendCallback(connectionId);

    // 15 minutes doubled 5 times is 8 h.
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ attempts: 6, nextAttemptAt: now + 6 * hour });
  });

  it("waits for the reset of a month 429 without spending an attempt", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId));
    const limit = readFixture("rate-limit-month.spec.json") as { status: number; headers: Record<string, string>; body: object };
    holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).reply(limit.status, limit.body, limit.headers);

    await sendCallback(connectionId);

    // X-RateLimit-Reset 1798761600 (2027-01-01T00:00:00Z).
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({
      state: "toBook",
      attempts: 0,
      nextAttemptAt: 1798761600000,
      waitingFor: "holdedQuotaReset",
    });

    // After the reset, another failure is no longer a quota wait.
    vi.setSystemTime(1798761600000);
    mockInvoice();
    mockFailingPost(503);
    await sendCallback(connectionId);
    const row = await bookings.get(connectionId, paymentId);
    expect(row?.attempts).toBe(1);
    expect(row?.waitingFor).toBeUndefined();
  });

  it("waits 6 h on a Holded 401, marks the key invalid, and a later booking marks it ok", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId));
    holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).reply(401, readFixture("error-invalid-key.json").body);

    await sendCallback(connectionId);

    expect(await bookings.get(connectionId, paymentId)).toMatchObject({
      state: "toBook",
      attempts: 0,
      nextAttemptAt: now + 6 * hour,
    });
    // Only a month 429 shows "waiting for the Holded quota reset".
    expect((await bookings.get(connectionId, paymentId))?.waitingFor).toBeUndefined();
    expect((await connections.get(connectionId))?.health.holdedKey).toBe("invalid");

    vi.setSystemTime(now + 6 * hour);
    mockInvoice();
    mockBookingPost();
    await sendCallback(connectionId);

    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
    expect((await connections.get(connectionId))?.health.holdedKey).toBe("ok");
  });

  it("fails the booking at the 20th retryable failure and logs it at critical level", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 });
    for (let attempt = 1; attempt < 20; attempt++) {
      await bookings.markRetry(connectionId, paymentId, now, { spendAttempt: true });
    }
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockFailingPost(503);

    await sendCallback(connectionId);

    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ state: "failed", holdedStatus: 503 });
    expect(readLogLevels("booking_failed")).toEqual(["critical"]);
  });

  it("fails the booking at once on a Holded 403, and Retry sets it back to toBook", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    holded(holdedKey)
      .post(`/api/v2/invoices/${invoiceId}/payments`)
      .reply(403, readFixture("error-missing-write-scope.json").body);

    await sendCallback(connectionId);

    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ state: "failed", holdedStatus: 403 });

    const retry = await call("POST", `/api/bookings/${paymentId}/retry`, { cookie: await buildCookie(connectionId) });

    expect(retry.status).toBe(204);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({
      state: "toBook",
      attempts: 0,
      nextAttemptAt: now,
    });
  });
});

it("refuses Retry of a booking that is not failed", async () => {
  const { connectionId } = await seedPaidInvoice();
  await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 });
  await bookings.markBooked(connectionId, paymentId);

  const response = await call("POST", `/api/bookings/${paymentId}/retry`, { cookie: await buildCookie(connectionId) });

  expect(response.status).toBe(409);
  expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
});
