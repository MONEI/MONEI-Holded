import type { Payment } from "@monei-js/node-sdk";
import { type Booking, type BookingFields, QUIET_PERIOD_MS } from "../db/bookings.ts";
import type { Deadline } from "../deadline.ts";
import type { AppContext } from "../handlers/context.ts";
import type { Connection } from "../db/connections.ts";
import { HoldedError } from "../holded/schemas.ts";
import { log } from "../log.ts";
import { MoneiAuthError } from "../monei/errors.ts";
import { isPaidStatus } from "../pay/decide.ts";
import { toMadridDate } from "./madridDate.ts";

// About 4 days (91.75 h) of retries for a Holded outage; a month 429 or a Holded 401 spends none.
const RETRY_BASE_MS = 15 * 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;
const MAX_ATTEMPTS = 20;

/**
 * The booking of a paid payment, or undefined when it is not paid. A first sight as SUCCEEDED
 * has `updatedAt` = the success time; as PAID_OUT or PARTIALLY_REFUNDED, `updatedAt` is the
 * payout or refund time, so the creation time is used.
 */
export function readBookingFields(payment: Payment): BookingFields | undefined {
  if (!isPaidStatus(payment.status) || !payment.orderId) return undefined;
  return toBookingFields(payment, payment.orderId);
}

/** The fields of a payment refunded before any booking: the `skipped` row shows it as refunded. */
export function readRefundedFields(payment: Payment): BookingFields | undefined {
  if (payment.status !== "REFUNDED" || !payment.orderId) return undefined;
  return toBookingFields(payment, payment.orderId);
}

function toBookingFields(payment: Payment, invoiceId: string): BookingFields {
  const paidAtSeconds =
    (payment.status === "SUCCEEDED" ? payment.updatedAt : undefined) ??
    payment.createdAt ??
    Math.floor(Date.now() / 1000);
  return {
    invoiceId,
    amount: payment.amount,
    method: payment.paymentMethod?.method ?? "",
    paidAt: paidAtSeconds * 1000,
  };
}

function buildDescription(connection: Connection, paymentId: string, method: string) {
  const prefix = connection.mode === "test" ? "MONEI TEST" : "MONEI";
  return method ? `${prefix} ${paymentId} · ${method}` : `${prefix} ${paymentId}`;
}

/**
 * Records a paid MONEI payment on its Holded invoice, at most once. The caller holds the
 * invoice lock. Runs only on a missing row (created from `fields`) or a due `toBook` row: a
 * `failed` row is booked again only after the merchant's Retry, because they may have recorded
 * it by hand. A Holded or MONEI failure stays in the row; only a failed row write throws.
 */
export async function bookPayment(
  ctx: AppContext,
  {
    connection,
    paymentId,
    fields,
    deadline,
  }: { connection: Connection; paymentId: string; fields?: BookingFields; deadline: Deadline },
) {
  const { connectionId } = connection;
  let booking = await ctx.bookings.get(connectionId, paymentId);
  if (!booking && fields) {
    await ctx.bookings.markToBook(connectionId, paymentId, fields);
    booking = await ctx.bookings.get(connectionId, paymentId);
  }
  if (booking?.state !== "toBook") return;
  const now = Date.now();
  if ((booking.nextAttemptAt ?? 0) > now) return;
  // Holded may still be writing an earlier POST.
  if (booking.postedAt !== undefined && booking.postedAt > now - QUIET_PERIOD_MS) {
    await ctx.bookings.markRetry(connectionId, paymentId, booking.postedAt + QUIET_PERIOD_MS, {
      spendAttempt: false,
    });
    return;
  }

  try {
    await postOnce(ctx, connection, booking, deadline);
  } catch (error) {
    await recordFailure(ctx, connection, booking, error);
  }
}

async function postOnce(ctx: AppContext, connection: Connection, booking: Booking, deadline: Deadline) {
  const { connectionId } = connection;
  const { paymentId, invoiceId } = booking;
  const holded = await ctx.openHoldedFor(connection, deadline);
  const invoice = await holded.getInvoice(invoiceId);

  // Holded keeps no description to search, so an earlier POST that landed is a payment id that
  // was not on the invoice at the claim, with the booking amount. A same-amount payment the
  // merchant records by hand in that window matches too: the safe side (no double booking).
  if (booking.postedAt !== undefined) {
    const known = new Set(booking.knownPaymentIds ?? []);
    const landed = invoice.payments.find(({ id, amount }) => !known.has(id) && amount === booking.amount);
    if (landed) {
      await markBooked(ctx, connection, booking, landed.id);
      return;
    }
  }

  const monei = await ctx.openMoneiFor(connection, deadline);
  const payment = await monei.getPayment(paymentId);
  if (payment.status === "REFUNDED") {
    const { amount, method, paidAt } = booking;
    await ctx.bookings.markSkipped(connectionId, paymentId, { invoiceId, amount, method, paidAt });
    log("info", "booking_skipped_refunded", { connectionId, paymentId, invoiceId });
    return;
  }

  const claim = await ctx.bookings.markPosted(
    connectionId,
    paymentId,
    invoice.payments.map(({ id }) => id),
  );
  if (claim === "held") return;
  await holded.createInvoicePayment(invoiceId, {
    amount: booking.amount,
    date: toMadridDate(booking.paidAt / 1000),
    description: buildDescription(connection, paymentId, booking.method),
    treasuryId: connection.treasuryId,
  });
  await markBooked(ctx, connection, booking);
}

async function markBooked(ctx: AppContext, connection: Connection, booking: Booking, holdedPaymentId?: string) {
  const { paymentId, invoiceId } = booking;
  await ctx.bookings.markBooked(connection.connectionId, paymentId, holdedPaymentId);
  // The cached read still asks for the booked amount; with no Holded webhook nothing else drops it.
  await ctx.invoices.dropHoldedRead(connection.connectionId, invoiceId);
  // Holded just accepted this key; a key replaced meanwhile keeps its own health.
  await ctx.connections.setHealth(connection.connectionId, connection.holdedKey, { holdedKey: "ok" });
  log("info", "booking_booked", { connectionId: connection.connectionId, paymentId, holdedPaymentId });
}

async function recordFailure(ctx: AppContext, connection: Connection, booking: Booking, error: unknown) {
  const { connectionId } = connection;
  const { paymentId, invoiceId } = booking;
  const ids = { connectionId, paymentId, invoiceId };
  const now = Date.now();

  if (error instanceof HoldedError && error.kind === "monthLimit") {
    await ctx.bookings.markRetry(connectionId, paymentId, error.retryAt ?? now + RETRY_MAX_MS, {
      spendAttempt: false,
      waitingFor: "holdedQuotaReset",
    });
    log("warning", "booking_waits_for_holded_quota", ids, error);
    return;
  }
  if (error instanceof HoldedError && error.kind === "unauthorized") {
    await ctx.bookings.markRetry(connectionId, paymentId, now + RETRY_MAX_MS, { spendAttempt: false });
    await ctx.connections.setHealth(connectionId, connection.holdedKey, { holdedKey: "invalid" });
    log("error", "booking_holded_key_refused", ids, error);
    return;
  }
  // Another Holded 4xx will not change on its own.
  if (error instanceof HoldedError && error.kind === "refused") {
    await ctx.bookings.markFailed(connectionId, paymentId, error.status);
    log("critical", "booking_failed", ids, error);
    return;
  }

  // Holded retryable (an outage, or a 2xx body we cannot read), and failures that are not a
  // Holded answer (the MONEI read, the table): retried, so a row never stays due forever.
  const holdedStatus = error instanceof HoldedError ? error.status : undefined;
  if (booking.attempts + 1 >= MAX_ATTEMPTS) {
    await ctx.bookings.markFailed(connectionId, paymentId, holdedStatus);
    log("critical", "booking_failed", ids, error);
    return;
  }
  const delay = Math.min(RETRY_BASE_MS * 2 ** booking.attempts, RETRY_MAX_MS);
  await ctx.bookings.markRetry(connectionId, paymentId, now + delay, { spendAttempt: true });
  log(readRetryLogLevel(connection, error), "booking_retry_later", ids, error);
}

// A disconnected connection's merchant was told to revoke the old MONEI key.
function readRetryLogLevel(connection: Connection, error: unknown) {
  if (error instanceof MoneiAuthError) return connection.disconnectedAt === undefined ? "critical" : "warning";
  return error instanceof HoldedError ? "warning" : "error";
}
