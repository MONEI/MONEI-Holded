import { fail, respondNoContent } from "../http/respond.ts";
import type { AppContext } from "./context.ts";
import type { Connection } from "./session.ts";

const paymentIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

/** The merchant's Retry of a `failed` booking: it becomes `toBook`, due now, for the sweep. */
export async function retryBooking(_request: Request, ctx: AppContext, connection: Connection, paymentId: string) {
  if (!paymentIdPattern.test(paymentId)) return fail(404, "Booking not found.");
  const outcome = await ctx.bookings.retry(connection.connectionId, paymentId);
  if (outcome === "unchanged") return fail(409, "Only a failed booking can be retried.");
  return respondNoContent();
}
