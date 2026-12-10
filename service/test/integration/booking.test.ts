import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { bookPayment } from "../../src/booking/book.ts";
import type { BookingFields } from "../../src/db/bookings.ts";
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

const { table, connections, bookings, seedPaidInvoice } = usePaidInvoice();
const ctx = createAppContext(testEnv, table);

const minute = 60_000;
const fields: BookingFields = { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 };
/** Already on the invoice before our POST. */
const earlierPayment = { id: "6b1ae13c06d13f792b0b37fb", amount: "234.56" };
/** What Holded made of our POST. */
const ourPayment = { id: "6b1b0a000000000000000001", amount: "121.00" };

async function book(connectionId: string) {
  const connection = await connections.get(connectionId);
  if (!connection) throw new Error("Connection missing");
  await bookPayment(ctx, { connection, paymentId, fields, deadline: new Deadline(20_000) });
}

/** A first attempt whose POST gets no answer: Holded may or may not have stored it. */
async function bookWithLostResponse(connectionId: string, moneiAccountId: string) {
  mockPayment(buildPayment(moneiAccountId));
  mockInvoice([earlierPayment]);
  holded(holdedKey).post(`/api/v2/invoices/${invoiceId}/payments`).replyWithError("socket hang up");
  await book(connectionId);
  expect(await bookings.get(connectionId, paymentId)).toMatchObject({
    state: "toBook",
    postedAt: now,
    knownPaymentIds: [earlierPayment.id],
    nextAttemptAt: now + 15 * minute,
  });
  vi.setSystemTime(now + 15 * minute);
}

describe("an earlier POST with a lost answer", () => {
  it("finds the payment Holded stored and posts no second one", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookWithLostResponse(connectionId, moneiAccountId);
    mockInvoice([earlierPayment, ourPayment]);
    const otherCalls = recordOtherHoldedCalls();

    await book(connectionId);

    expect(await bookings.get(connectionId, paymentId)).toMatchObject({
      state: "booked",
      holdedPaymentId: ourPayment.id,
    });
    expect(otherCalls).toEqual([]);
  });

  it("posts once when the new Holded payment has another amount", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookWithLostResponse(connectionId, moneiAccountId);
    // A payment the merchant recorded by hand meanwhile.
    mockInvoice([earlierPayment, { id: "6b1b0a000000000000000002", amount: "50.00" }]);
    const bodies = mockBookingPost();
    const otherCalls = recordOtherHoldedCalls();

    await book(connectionId);

    expect(bodies).toHaveLength(1);
    expect(otherCalls).toEqual([]);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
  });

  it("posts once when Holded never stored the POST", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookWithLostResponse(connectionId, moneiAccountId);
    mockInvoice([earlierPayment]);
    const bodies = mockBookingPost();
    const otherCalls = recordOtherHoldedCalls();

    await book(connectionId);

    expect(bodies).toHaveLength(1);
    expect(otherCalls).toEqual([]);
  });

  it("makes no Holded call within 2 minutes of a claimed POST, and waits out the rest", async () => {
    const { connectionId } = await seedPaidInvoice();
    // A run that stopped right after its claim left the row due.
    await bookings.markToBook(connectionId, paymentId, fields);
    await bookings.markPosted(connectionId, paymentId, [earlierPayment.id]);
    vi.setSystemTime(now + minute);
    const otherCalls = recordOtherHoldedCalls();

    await book(connectionId);

    expect(otherCalls).toEqual([]);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({
      state: "toBook",
      nextAttemptAt: now + 2 * minute,
      attempts: 0,
    });
  });
});

it("retries later, with no POST, when the MONEI read before the POST fails", async () => {
  const { connectionId } = await seedPaidInvoice();
  mockInvoice();
  nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(500, { message: "Internal error" });
  const otherCalls = recordOtherHoldedCalls();

  await book(connectionId);

  expect(otherCalls).toEqual([]);
  expect(await bookings.get(connectionId, paymentId)).toMatchObject({
    state: "toBook",
    attempts: 1,
    nextAttemptAt: now + 15 * minute,
  });
});

it("makes no Holded call for a failed booking", async () => {
  const { connectionId } = await seedPaidInvoice();
  await bookings.markToBook(connectionId, paymentId, fields);
  await bookings.markFailed(connectionId, paymentId, 422);
  const otherCalls = recordOtherHoldedCalls();

  await book(connectionId);

  expect(otherCalls).toEqual([]);
  expect((await bookings.get(connectionId, paymentId))?.state).toBe("failed");
});

it("skips a waiting booking whose payment was refunded meanwhile, with no Holded POST", async () => {
  const { connectionId, moneiAccountId } = await seedPaidInvoice();
  const limit = readFixture("rate-limit-month.spec.json") as { status: number; headers: Record<string, string>; body: object };
  holded(holdedKey).get(`/api/v2/invoices/${invoiceId}`).reply(limit.status, limit.body, limit.headers);
  await book(connectionId);
  expect((await bookings.get(connectionId, paymentId))?.state).toBe("toBook");

  vi.setSystemTime(1798761600000);
  mockPayment(buildPayment(moneiAccountId, { status: "REFUNDED", refundedAmount: 12100 }));
  mockInvoice();
  const otherCalls = recordOtherHoldedCalls();
  await book(connectionId);

  expect(otherCalls).toEqual([]);
  expect((await bookings.get(connectionId, paymentId))?.state).toBe("skipped");
});
