import { expect, it, vi } from "vitest";
import type { BookingFields } from "../../src/db/bookings.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { runSweep } from "../../src/handlers/sweep.ts";
import { testEnv } from "./apiServer.ts";
import {
  buildPayment,
  createdAt,
  invoiceId,
  mockBookingPost,
  mockInvoice,
  mockPayment,
  now,
  paymentId,
  usePaidInvoice,
} from "./paidInvoice.ts";

const { table, call, buildCookie, connections, invoices, bookings, seedConnection, seedPaidInvoice } =
  usePaidInvoice();
const ctx = createAppContext(testEnv, table);

const fields: BookingFields = { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 };

type Listing = {
  invoices: { invoiceId: string; documentNumber: string; payUrl: string; booking?: { state: string } }[];
  unbooked: { paymentId: string; state: string; holdedStatus?: number; documentNumber?: string }[];
  previous: {
    connectionId: string;
    disconnectedAt: number;
    purgeBy: number;
    bookings: { paymentId: string; state: string; documentNumber?: string }[];
  }[];
};

async function list(connectionId: string) {
  const response = await call("GET", "/api/invoices", { cookie: await buildCookie(connectionId) });
  expect(response.status).toBe(200);
  return { text: await response.clone().text(), listing: (await response.json()) as Listing };
}

it("lists only the session connection's invoices, each with a working pay link", async () => {
  const own = await seedConnection();
  const other = await seedConnection();
  await invoices.upsertFromWebhook(own.connectionId, "6b1ae180e4b5de4de4028da1", "F-OWN-1");
  await invoices.upsertFromWebhook(other.connectionId, "6b1ae180e4b5de4de4028da2", "F-OTHER-1");

  const { listing } = await list(own.connectionId);

  expect(listing.invoices.map(({ documentNumber }) => documentNumber)).toEqual(["F-OWN-1"]);
  const page = await call("GET", new URL(listing.invoices[0]?.payUrl ?? "").pathname, { origin: undefined });
  expect(await page.text()).toContain("F-OWN-1");
});

// Holded ids order by creation: an old draft approved after 50 newer invoices must still show.
it("lists the latest approved invoice first, whatever its creation order", async () => {
  const { connectionId } = await seedConnection();
  await invoices.upsertFromWebhook(connectionId, "6b1ae180e4b5de4de4028db2", "F-CREATED-LATER");
  vi.setSystemTime(now + 60_000);
  await invoices.upsertFromWebhook(connectionId, "6b1ae180e4b5de4de4028db1", "F-APPROVED-LATER");

  const { listing } = await list(connectionId);

  expect(listing.invoices.map(({ documentNumber }) => documentNumber)).toEqual(["F-APPROVED-LATER", "F-CREATED-LATER"]);
});

// The merchant records a refused payment by hand, so the unbooked rows name the invoice.
it("lists a failed booking with its Holded status, on its invoice and among the unbooked with its number", async () => {
  const { connectionId } = await seedPaidInvoice();
  await invoices.setCurrentPayment(connectionId, invoiceId, paymentId);
  await bookings.markToBook(connectionId, paymentId, fields);
  await bookings.markFailed(connectionId, paymentId, 422);

  const { listing } = await list(connectionId);

  expect(listing.invoices[0]?.booking).toMatchObject({ state: "failed" });
  expect(listing.unbooked).toEqual([
    expect.objectContaining({ paymentId, state: "failed", holdedStatus: 422, documentNumber: "F-2026-001" }),
  ]);
});

it("shows an earlier connection's failed booking under Previous connection, and its Retry books it", async () => {
  const earlier = await seedPaidInvoice();
  await bookings.markToBook(earlier.connectionId, paymentId, fields);
  await bookings.markFailed(earlier.connectionId, paymentId, 422);
  await connections.disconnect(earlier.connectionId);
  const current = await seedConnection({ moneiAccountId: earlier.moneiAccountId });

  const { text, listing } = await list(current.connectionId);

  expect(listing.previous).toEqual([
    {
      connectionId: earlier.connectionId,
      disconnectedAt: now,
      // 90 days after the disconnect.
      purgeBy: Date.UTC(2027, 2, 10, 23, 40),
      bookings: [expect.objectContaining({ paymentId, state: "failed", documentNumber: "F-2026-001" })],
    },
  ]);
  const stored = await connections.get(earlier.connectionId);
  for (const secret of ["holded-booking-key", "pk_test_booking_key", stored?.holdedKey, stored?.moneiKey]) {
    expect(text).not.toContain(secret);
  }

  const retry = await call("POST", `/api/bookings/${paymentId}/retry`, {
    cookie: await buildCookie(current.connectionId),
    body: { connectionId: earlier.connectionId },
  });
  expect(retry.status).toBe(204);
  mockPayment(buildPayment(earlier.moneiAccountId));
  mockInvoice();
  const posts = mockBookingPost();
  await runSweep(ctx);

  expect(posts).toHaveLength(1);
  expect((await bookings.get(earlier.connectionId, paymentId))?.state).toBe("booked");
});

it("refuses a Retry of another MONEI account's disconnected connection", async () => {
  const victim = await seedConnection();
  await bookings.markToBook(victim.connectionId, paymentId, fields);
  await bookings.markFailed(victim.connectionId, paymentId, 422);
  await connections.disconnect(victim.connectionId);
  const attacker = await seedConnection();

  const retry = await call("POST", `/api/bookings/${paymentId}/retry`, {
    cookie: await buildCookie(attacker.connectionId),
    body: { connectionId: victim.connectionId },
  });

  expect(retry.status).toBe(404);
  expect((await bookings.get(victim.connectionId, paymentId))?.state).toBe("failed");
  // The listing would show the victim's payment ids and amounts.
  expect((await list(attacker.connectionId)).listing.previous).toEqual([]);
});
