import type { Payment } from "@monei-js/node-sdk";
import { z } from "zod";
import { bookPayment, readBookingFields, readRefundedFields } from "../booking/book.ts";
import { connectionIdSchema } from "../db/connections.ts";
import { paymentIdSchema } from "../db/payments.ts";
import { log } from "../log.ts";
import { MoneiAuthError, readMoneiHttpStatus } from "../monei/errors.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

const callbackBody = z.object({ id: paymentIdSchema });

const respond = (status: number) => new Response(null, { status });

/**
 * MONEI payment callback. Unsigned: the body gives only the payment id, and only the payment
 * fetched with the connection's key is trusted. A 2xx is final for MONEI; a non-2xx is retried
 * hourly (and the first failed live callback emails the merchant), so only a failure to read the
 * payment or to store the booking marker answers non-2xx. A Holded failure stays in the marker.
 */
export async function receiveMoneiCallback(request: Request, ctx: AppContext, connectionId: string) {
  const connection = connectionIdSchema.safeParse(connectionId).success
    ? await ctx.connections.get(connectionId)
    : undefined;
  if (!connection) return respond(204);

  const body = callbackBody.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return respond(401);
  const paymentId = body.data.id;
  const ids = { connectionId, paymentId };
  // Only a payment this connection made: a forged id costs no MONEI call.
  if (!(await ctx.payments.get(connectionId, paymentId))) return respond(401);

  const deadline = createRequestDeadline();
  let payment: Payment;
  try {
    const monei = await ctx.openMoneiFor(connection, deadline);
    payment = await monei.getPayment(paymentId);
  } catch (error) {
    if (readMoneiHttpStatus(error) === 404) return respond(204);
    // A disconnected connection's merchant was told to revoke the old key.
    const isKeyRefused = error instanceof MoneiAuthError && connection.disconnectedAt === undefined;
    log(isKeyRefused ? "critical" : "warning", "callback_payment_fetch_failed", ids, error);
    return respond(502);
  }

  if (
    payment.id !== paymentId ||
    payment.accountId !== connection.moneiAccountId ||
    payment.livemode !== (connection.mode === "live") ||
    !payment.orderId ||
    !(await ctx.invoices.get(connectionId, payment.orderId))
  ) {
    log("warning", "callback_payment_mismatch", ids);
    return respond(204);
  }
  const refunded = readRefundedFields(payment);
  // Else the dashboard shows "Not paid yet" for a payment MONEI will not let the link replace.
  // Only a missing row: a `failed` row may be one the merchant recorded by hand.
  if (refunded && !(await ctx.bookings.get(connectionId, paymentId))) {
    await ctx.bookings.markSkipped(connectionId, paymentId, refunded);
  }
  const fields = readBookingFields(payment);
  if (!fields) return respond(204);

  // No lock: the marker only creates a missing row, so a replay never re-arms a `failed` row
  // the merchant may have recorded by hand. A failed write throws: the entry answers 500 and
  // logs it at critical level, so MONEI retries.
  await ctx.bookings.markToBook(connectionId, paymentId, fields);

  const booking = await ctx.bookings.get(connectionId, paymentId);
  if (booking?.state !== "toBook") return respond(200);
  // A held lock leaves the marker to the sweep.
  await ctx.locks.runWithLock(connectionId, fields.invoiceId, async () => {
    try {
      await bookPayment(ctx, { connection, paymentId, deadline });
    } catch (error) {
      log("critical", "callback_booking_failed", ids, error);
    }
  });
  return respond(200);
}
