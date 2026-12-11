import { expect, it } from "vitest";
import { decidePayAction, type PayBooking, type PayInvoice } from "../../src/pay/decide.ts";

const now = Date.UTC(2026, 11, 10, 12, 0);
const open: PayInvoice = { pendingAmount: 12100, currency: "EUR", status: "pending", draft: false };
const completed: PayInvoice = { pendingAmount: 0, currency: "EUR", status: "completed", draft: false };
const notDue: PayBooking = { state: "toBook", nextAttemptAt: now + 60_000 };

it.each<[string, PayInvoice, { status: string; amount: number } | undefined, PayBooking | undefined, string]>([
  ["SUCCEEDED, not booked", open, { status: "SUCCEEDED", amount: 12100 }, undefined, "book"],
  ["PAID_OUT, not booked", open, { status: "PAID_OUT", amount: 12100 }, undefined, "book"],
  ["PARTIALLY_REFUNDED, not booked", open, { status: "PARTIALLY_REFUNDED", amount: 12100 }, undefined, "book"],
  ["SUCCEEDED, not booked, on a completed invoice", completed, { status: "SUCCEEDED", amount: 12100 }, undefined, "book"],
  ["SUCCEEDED, toBook row due now", open, { status: "SUCCEEDED", amount: 12100 }, { state: "toBook", nextAttemptAt: now }, "book"],
  ["SUCCEEDED, failed booking", open, { status: "SUCCEEDED", amount: 12100 }, { state: "failed" }, "paid"],
  ["SUCCEEDED, toBook row not yet due", open, { status: "SUCCEEDED", amount: 12100 }, notDue, "paid"],
  ["SUCCEEDED, booked, amount still pending", open, { status: "SUCCEEDED", amount: 12100 }, { state: "booked" }, "contactMerchant"],
  ["REFUNDED, not booked, amount pending", open, { status: "REFUNDED", amount: 12100 }, undefined, "contactMerchant"],
  ["draft", { ...open, draft: true }, undefined, undefined, "nothingPending"],
  ["cancelled with a PENDING payment", { ...open, status: "cancelled" }, { status: "PENDING", amount: 12100 }, undefined, "cancelOnly"],
  ["pending 0", { ...open, pendingAmount: 0, status: "partial" }, undefined, undefined, "nothingPending"],
  ["non-EUR", { ...open, currency: "USD" }, undefined, undefined, "contactMerchant"],
  ["non-EUR with a PENDING payment", { ...open, currency: "USD" }, { status: "PENDING", amount: 12100 }, undefined, "cancelOnly"],
  ["no payment", open, undefined, undefined, "create"],
  ["PENDING, same amount", open, { status: "PENDING", amount: 12100 }, undefined, "reuse"],
  ["PENDING, other amount", open, { status: "PENDING", amount: 10000 }, undefined, "replace"],
  ["PENDING_PROCESSING", open, { status: "PENDING_PROCESSING", amount: 12100 }, undefined, "inProgress"],
  ["FAILED", open, { status: "FAILED", amount: 12100 }, undefined, "create"],
  ["CANCELED", open, { status: "CANCELED", amount: 12100 }, undefined, "create"],
  ["EXPIRED", open, { status: "EXPIRED", amount: 12100 }, undefined, "create"],
])("%s → %s", (_case, invoice, payment, booking, expected) => {
  expect(decidePayAction({ invoice, payment, booking, now })).toBe(expected);
});
