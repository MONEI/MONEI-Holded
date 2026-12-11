import { z } from "zod";
import { fail, readBody, respondNoContent } from "../http/respond.ts";
import type { AppContext } from "./context.ts";
import { type Connection, connectionIdSchema } from "../db/connections.ts";
import { paymentIdSchema } from "../db/payments.ts";

// No body retries a booking of the session's connection; `connectionId` names an earlier one.
const retryInput = z.strictObject({ connectionId: connectionIdSchema.optional() }).default({});

/**
 * The merchant's Retry of a `failed` booking: it becomes `toBook`, due now, for the sweep. A
 * booking of an earlier connection ("Previous connection") is accepted only when that connection
 * is disconnected and belongs to the same MONEI account; every refusal answers 404.
 */
export async function retryBooking(request: Request, ctx: AppContext, connection: Connection, paymentId: string) {
  const input = await readBody(request, retryInput);
  if (!input) return fail(400, "Invalid retry request.");
  if (!paymentIdSchema.safeParse(paymentId).success) return fail(404, "Booking not found.");

  let targetId = connection.connectionId;
  if (input.connectionId && input.connectionId !== connection.connectionId) {
    const earlier = await ctx.connections.get(input.connectionId);
    if (earlier?.disconnectedAt === undefined || earlier.moneiAccountId !== connection.moneiAccountId) {
      return fail(404, "Booking not found.");
    }
    targetId = earlier.connectionId;
  }

  const outcome = await ctx.bookings.retry(targetId, paymentId);
  if (outcome === "unchanged") return fail(409, "Only a failed booking can be retried.");
  return respondNoContent();
}
