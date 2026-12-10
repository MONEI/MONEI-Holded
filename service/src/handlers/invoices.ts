import { respondJson } from "../http/respond.ts";
import type { AppContext } from "./context.ts";
import { buildPayUrl } from "./pay.ts";
import type { Connection } from "./session.ts";
import { MAX_RETENTION_MS } from "./sweep.ts";

const RECENT_INVOICES = 50;

type Booking = NonNullable<Awaited<ReturnType<AppContext["bookings"]["get"]>>>;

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
    nextAttemptAt: booking.nextAttemptAt,
  };
}

/**
 * The config page's lists, from our rows only (no MONEI or Holded call): recent invoices with
 * their pay link and the booking of their current payment, the unbooked bookings, and the
 * unbooked bookings of earlier connections of the same MONEI account.
 */
export async function listInvoices(_request: Request, ctx: AppContext, connection: Connection) {
  const { connectionId } = connection;
  const [rows, unbooked, previous] = await Promise.all([
    ctx.invoices.listRecent(connectionId, RECENT_INVOICES),
    ctx.bookings.listByState(connectionId, ["toBook", "failed"]),
    listPreviousConnections(ctx, connection),
  ]);
  const invoices = await Promise.all(
    rows.map(async (row) => {
      const booking = row.paymentId ? await ctx.bookings.get(connectionId, row.paymentId) : undefined;
      return {
        invoiceId: row.invoiceId,
        documentNumber: row.documentNumber,
        approvedAt: row.approvedAt,
        payUrl: buildPayUrl(ctx, await ctx.payLinks.createPayToken({ connectionId, invoiceId: row.invoiceId })),
        booking: booking && toBookingView(booking),
      };
    }),
  );
  return respondJson({ invoices, unbooked: unbooked.map(toBookingView), previous });
}

async function listPreviousConnections(ctx: AppContext, connection: Connection) {
  const earlier = (await ctx.connections.list()).filter(
    (other) => other.disconnectedAt !== undefined && other.moneiAccountId === connection.moneiAccountId,
  );
  const views = await Promise.all(
    earlier.map(async (other) => ({
      connectionId: other.connectionId,
      disconnectedAt: other.disconnectedAt,
      // The latest purge date: one with unbooked rows is purged 90 days after the disconnect.
      purgeBy: (other.disconnectedAt ?? 0) + MAX_RETENTION_MS,
      bookings: (await ctx.bookings.listByState(other.connectionId, ["toBook", "failed"])).map(toBookingView),
    })),
  );
  return views.filter(({ bookings }) => bookings.length > 0);
}
