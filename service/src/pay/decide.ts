/** The invoice fields the pay rules read: a live Holded read or the invoice row's cached read. Cents. */
export type PayInvoice = { pendingAmount: number; currency: string; status: string; draft: boolean };
export type PayPayment = { status: string; amount: number };
export type PayBooking = { state: string; nextAttemptAt?: number };

export type PayAction =
  | "reuse"
  | "replace"
  | "cancelOnly"
  | "create"
  | "book"
  | "paid"
  | "nothingPending"
  | "contactMerchant"
  | "inProgress";

// No AUTH flow, so AUTHORIZED never occurs. A refund keeps the sale; REFUNDED before booking is skipped.
const paidStatuses = new Set(["SUCCEEDED", "PAID_OUT", "PARTIALLY_REFUNDED"]);
// MONEI accepts a new payment for the same orderId after these.
const finishedUnpaidStatuses = new Set(["FAILED", "CANCELED", "EXPIRED"]);

export function isPaidStatus(status: string) {
  return paidStatuses.has(status);
}

/** A pay POST creates a new payment when the current one ended in one of these statuses. */
export function isFinishedUnpaid(status: string) {
  return finishedUnpaidStatuses.has(status);
}

function isPayable(invoice: PayInvoice) {
  return (
    !invoice.draft &&
    invoice.status !== "cancelled" &&
    invoice.status !== "completed" &&
    invoice.pendingAmount > 0
  );
}

/** A PENDING payment of `amount` may still be paid: the invoice asks for exactly that amount in EUR. */
export function isPayableAt(invoice: PayInvoice, amount: number) {
  return isPayable(invoice) && invoice.currency === "EUR" && invoice.pendingAmount === amount;
}

/**
 * `book` or `paid` for a paid payment whose booking is not done, else undefined. Needs no
 * invoice: the money was received, so it is booked even on a completed or cancelled invoice.
 */
export function decidePaidAction({
  payment,
  booking,
  now,
}: {
  payment?: PayPayment;
  booking?: PayBooking;
  now: number;
}): "book" | "paid" | undefined {
  if (!payment || !isPaidStatus(payment.status)) return undefined;
  if (!booking) return "book";
  if (booking.state === "toBook") return (booking.nextAttemptAt ?? 0) <= now ? "book" : "paid";
  // A failed booking waits for the merchant's Retry: they may have recorded it by hand.
  if (booking.state === "failed") return "paid";
  return undefined;
}

export function decidePayAction({
  invoice,
  payment,
  booking,
  now,
}: {
  invoice: PayInvoice;
  payment?: PayPayment;
  booking?: PayBooking;
  now: number;
}): PayAction {
  const paidAction = decidePaidAction({ payment, booking, now });
  if (paidAction) return paidAction;

  if (!isPayable(invoice)) return payment?.status === "PENDING" ? "cancelOnly" : "nothingPending";
  if (invoice.currency !== "EUR") return payment?.status === "PENDING" ? "cancelOnly" : "contactMerchant";
  if (!payment || isFinishedUnpaid(payment.status)) return "create";
  if (payment.status === "PENDING") return isPayableAt(invoice, payment.amount) ? "reuse" : "replace";
  if (payment.status === "PENDING_PROCESSING") return "inProgress";
  // Paid (booked) or REFUNDED with an amount still pending: MONEI refuses a new payment for this orderId.
  return "contactMerchant";
}
