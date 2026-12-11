import type { Booking } from "../db/bookings.ts";
import { type Connection, MAX_RETENTION_MS } from "../db/connections.ts";
import { respondJson } from "../http/respond.ts";
import { buildPayUrl } from "../payLink.ts";
import type { AppContext } from "./context.ts";

const RECENT_INVOICES = 50;

// Named fields only: no key, secret or ciphertext leaves this view.
function toBookingView(booking: Booking) {
  return {
    paymentId: booking.paymentId,
    invoiceId: booking.invoiceId,
    state: booking.state,
    amount: booking.amount,
    paidAt: booking.paidAt,
    holdedStatus: booking.holdedStatus,
    waitingFor: booking.waitingFor,
  };
}

/** Unbooked bookings with their invoice number: the merchant may record them by hand in Holded. */
async function listUnbookedViews(ctx: AppContext, connectionId: string) {
  const unbooked = await ctx.bookings.listUnbooked(connectionId);
  return Promise.all(
    unbooked.map(async (booking) => ({
      ...toBookingView(booking),
      documentNumber: (await ctx.invoices.get(connectionId, booking.invoiceId))?.documentNumber,
    })),
  );
}

/**
 * The config page's lists, from our rows only (no MONEI or Holded call): recent invoices with
 * their pay link and the booking of their current payment, the unbooked bookings, and the
 * unbooked bookings of earlier connections of the same MONEI account.
 */
export async function listInvoices(_request: Request, ctx: AppContext, connection: Connection) {
  const { connectionId } = connection;
  const [rows, unbooked, previous] = await Promise.all([
    ctx.invoices.listLatestApproved(connectionId, RECENT_INVOICES),
    listUnbookedViews(ctx, connectionId),
    listPreviousConnections(ctx, connection),
  ]);
  const invoices = await Promise.all(
    rows.map(async (row) => {
      const booking = row.paymentId ? await ctx.bookings.get(connectionId, row.paymentId) : undefined;
      return {
        invoiceId: row.invoiceId,
        documentNumber: row.documentNumber,
        approvedAt: row.approvedAt,
        payUrl: buildPayUrl(
          ctx.env.PUBLIC_BASE_URL,
          await ctx.payLinks.createPayToken({ connectionId, invoiceId: row.invoiceId }),
        ),
        booking: booking && toBookingView(booking),
      };
    }),
  );
  return respondJson({ invoices, unbooked, previous });
}

async function listPreviousConnections(ctx: AppContext, connection: Connection) {
  const earlier = await ctx.connections.listPrevious(connection.moneiAccountId);
  const views = await Promise.all(
    earlier.map(async (other) => ({
      connectionId: other.connectionId,
      disconnectedAt: other.disconnectedAt,
      // The latest purge date: one with unbooked rows is purged 90 days after the disconnect.
      purgeBy: (other.disconnectedAt ?? 0) + MAX_RETENTION_MS,
      bookings: await listUnbookedViews(ctx, other.connectionId),
    })),
  );
  return views.filter(({ bookings }) => bookings.length > 0);
}
