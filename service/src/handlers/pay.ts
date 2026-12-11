import { ApiException, type Payment, type PaymentCustomer } from "@monei-js/node-sdk";
import { z } from "zod";
import { bookPayment, readBookingFields } from "../booking/book.ts";
import type { Deadline } from "../deadline.ts";
import type { HoldedClient } from "../holded/client.ts";
import type { HoldedContact, HoldedInvoice } from "../holded/schemas.ts";
import { HoldedError, isHoldedNotFound } from "../holded/schemas.ts";
import { type PageLanguage, pickPageLanguage } from "../language.ts";
import { log } from "../log.ts";
import type { MoneiClient } from "../monei/client.ts";
import { MoneiAuthError, readMoneiHttpStatus } from "../monei/errors.ts";
import { decidePaidAction, decidePayAction, isPaidStatus, type PayAction, type PayInvoice } from "../pay/decide.ts";
import { buildPayUrl } from "../payLink.ts";
import { payMessages } from "../pay/messages.ts";
import { renderPayPage } from "../pay/pages.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import type { Booking } from "../db/bookings.ts";
import type { Connection } from "../db/connections.ts";
import type { Invoice } from "../db/invoices.ts";

// Bounds the Holded reads that presses of "Pagar" (by anyone with the link) can cause.
const HOLDED_READ_TTL_MS = 5 * 60_000;
const email = z.email();

/**
 * The contact fields MONEI accepts: `customer.email` must pass `z.email()` and `customer.name`
 * must equal its XSS-sanitized form, which changes only text with `<` or `>`. A refused field is
 * left out (else the create answers 400); the hosted page asks the buyer instead.
 */
function toCustomer(contact: HoldedContact): PaymentCustomer | undefined {
  const customer: PaymentCustomer = {};
  if (contact.email && email.safeParse(contact.email).success) customer.email = contact.email;
  if (contact.name && !/[<>]/.test(contact.name)) customer.name = contact.name;
  return Object.keys(customer).length ? customer : undefined;
}

async function readCustomer(holded: HoldedClient, contactId: string) {
  try {
    return toCustomer(await holded.getContact(contactId));
  } catch (error) {
    if (isHoldedNotFound(error)) return undefined;
    throw error;
  }
}

function redirectToPayment(payment: Payment, language: PageLanguage) {
  const redirectUrl = payment.nextAction?.redirectUrl;
  // No redirect, or COMPLETE (the provider answered and MONEI points at our own completeUrl):
  // the buyer is confirming this payment now.
  if (!redirectUrl || payment.nextAction?.type === "COMPLETE") {
    return renderPayPage(language, { kind: "inProgress" });
  }
  const url = new URL(redirectUrl);
  url.searchParams.set("locale", language);
  return new Response(null, { status: 303, headers: { location: url.toString(), "cache-control": "no-store" } });
}

/**
 * A card or Bizum payment in its 3-D Secure or bank step. The link is shared, so another press
 * must not enter the same challenge (it may be another person). MONEI expires such a payment
 * through a DynamoDB TTL set to 15 minutes after the step starts (best effort, so sometimes
 * later), then the link creates a new payment. Other methods keep a challenge until the
 * payment's 7-day expiry, so they still redirect.
 */
// MONEI's challenge steps: 3DS method (FRICTIONLESS_CHALLENGE), 3DS challenge, native Bizum.
const challengeTypes = new Set(["CHALLENGE", "FRICTIONLESS_CHALLENGE", "BIZUM_CHALLENGE"]);

function isInChallenge(payment: Payment) {
  const method = payment.paymentMethod?.method;
  return challengeTypes.has(payment.nextAction?.type ?? "") && (method === "card" || method === "bizum");
}

/** Books a paid payment unless another request holds the invoice lock: the callback or the sweep books it then. */
async function bookWithLock(ctx: AppContext, connection: Connection, payment: Payment, deadline: Deadline) {
  const fields = readBookingFields(payment);
  if (!fields) return;
  await ctx.locks.runWithLock(connection.connectionId, fields.invoiceId, () =>
    bookPayment(ctx, { connection, paymentId: payment.id, fields, deadline }),
  );
}

/**
 * GET has no side effects (mail scanners and link previews open it): the pay page comes from
 * our own row. Only `return=1`, MONEI's `completeUrl`, reads the payment.
 */
export async function showPayPage(request: Request, ctx: AppContext, token: string) {
  const acceptLanguage = request.headers.get("accept-language");
  const target = await ctx.payLinks.readPayToken(token);
  const connection = target ? await ctx.connections.get(target.connectionId) : undefined;
  const row = target && connection ? await ctx.invoices.get(connection.connectionId, target.invoiceId) : undefined;
  const language = pickPageLanguage({ invoiceLanguage: row?.language, acceptLanguage });
  if (!connection || !row) return renderPayPage(language, { kind: "invalid" });

  if (new URL(request.url).searchParams.get("return") === "1") {
    const page = await readReturnPage(ctx, connection, row, language);
    if (page) return page;
  }
  if (connection.disconnectedAt !== undefined) return renderPayPage(language, { kind: "invalid" });
  return renderPayPage(language, {
    kind: "pay",
    documentNumber: row.documentNumber,
    formAction: buildPayUrl(ctx.env.PUBLIC_BASE_URL, token),
  });
}

/**
 * The buyer back from MONEI. Works on a disconnected connection too: a buyer who just paid never
 * sees "Enlace no válido". Undefined means the pay page.
 */
async function readReturnPage(ctx: AppContext, connection: Connection, row: Invoice, language: PageLanguage) {
  const { connectionId } = connection;
  const paymentId = row.paymentId;
  if (!paymentId) return undefined;
  try {
    const deadline = createRequestDeadline();
    const monei = await ctx.openMoneiFor(connection, deadline);
    const payment = await monei.findPayment(paymentId);
    if (!payment) return undefined;
    const booking = await ctx.bookings.get(connectionId, paymentId);
    if (decidePaidAction({ payment, booking, now: Date.now() }) === "book") {
      await bookWithLock(ctx, connection, payment, deadline);
    }
    if (isPaidStatus(payment.status)) return renderPayPage(language, { kind: "thanks" });
    if (payment.status === "PENDING_PROCESSING") return renderPayPage(language, { kind: "inProgress" });
    return undefined;
  } catch (error) {
    // A disconnected connection's merchant was told to revoke the old MONEI key.
    const isQuiet = error instanceof MoneiAuthError && connection.disconnectedAt !== undefined;
    log(isQuiet ? "warning" : "critical", "pay_return_failed", { connectionId, paymentId }, error);
    return renderPayPage(language, { kind: "unavailable" });
  }
}

/** The "Pagar" form POST: a plain HTML form, so no write guard; the token is the authority. */
export async function payInvoice(request: Request, ctx: AppContext, token: string) {
  const acceptLanguage = request.headers.get("accept-language");
  const target = await ctx.payLinks.readPayToken(token);
  if (!target) return renderPayPage(pickPageLanguage({ acceptLanguage }), { kind: "invalid" });
  const { connectionId, invoiceId } = target;

  const outcome = await ctx.locks.runWithLock(connectionId, invoiceId, async (): Promise<Response | PayRedirect> => {
    // Read under the lock: the Holded webhook relies on it to see a payment this POST creates.
    const connection = await ctx.connections.get(connectionId);
    const row = connection ? await ctx.invoices.get(connectionId, invoiceId) : undefined;
    const language = pickPageLanguage({ invoiceLanguage: row?.language, acceptLanguage });
    if (!connection || connection.disconnectedAt !== undefined || !row) {
      return renderPayPage(language, { kind: "invalid" });
    }
    return payWithLock(ctx, { connection, row, invoiceId, token, acceptLanguage, language });
  });
  if (outcome !== "held") {
    const result = outcome.value;
    return result instanceof Response ? result : redirectUnlessChanged(ctx, { connectionId, invoiceId, ...result });
  }
  const row = await ctx.invoices.get(connectionId, invoiceId);
  return renderPayPage(pickPageLanguage({ invoiceLanguage: row?.language, acceptLanguage }), { kind: "inProgress" });
}

type PayRequest = {
  connection: Connection;
  row: Invoice;
  invoiceId: string;
  token: string;
  acceptLanguage: string | null;
  language: PageLanguage;
};

type SettledAction = Exclude<PayAction, "replace" | "cancelOnly">;

/** The payment to send the buyer to once the invoice lock is released; `seenChanges` is the row's `holdedChanges` under the lock. */
type PayRedirect = { payment: Payment; language: PageLanguage; seenChanges?: number };

// "replace" and "cancelOnly" need a PENDING payment to cancel; without one the buyer waits.
function toSettledAction(action: PayAction): SettledAction {
  return action === "replace" || action === "cancelOnly" ? "inProgress" : action;
}

/**
 * The cached Holded read while it is fresh, else a Holded read (cached for the next POST); the
 * page language follows a fresh read. "gone" when Holded has no such invoice, "changed" when a
 * Holded change event arrived during the read: the read may predate the change.
 */
async function readPayInvoice(
  ctx: AppContext,
  holded: HoldedClient,
  { connection, row, invoiceId, acceptLanguage, language }: PayRequest,
  now: number,
): Promise<{ invoice: PayInvoice; contactId?: string; language: PageLanguage } | "gone" | "changed"> {
  if (row.holded && now - row.holded.readAt < HOLDED_READ_TTL_MS) return { invoice: row.holded, language };
  let read: HoldedInvoice;
  try {
    read = await holded.getInvoice(invoiceId);
  } catch (error) {
    if (isHoldedNotFound(error)) return "gone";
    throw error;
  }
  const written = await ctx.invoices.setHoldedRead(connection.connectionId, invoiceId, {
    invoice: read,
    seenChanges: row.holdedChanges,
  });
  if (written === "unchanged") return "changed";
  return {
    invoice: read,
    contactId: read.contactId,
    language: pickPageLanguage({ invoiceLanguage: read.language, acceptLanguage }),
  };
}

/**
 * Decides the pay action. For "replace" and "cancelOnly" it cancels the PENDING payment first
 * and decides again, so the result never needs a cancel. Returns the payment the action uses.
 */
async function cancelAndDecide(
  monei: MoneiClient,
  { invoice, payment, booking, now }: { invoice: PayInvoice; payment?: Payment; booking?: Booking; now: number },
): Promise<{ action: SettledAction; payment?: Payment }> {
  const action = decidePayAction({ invoice, payment, booking, now });
  if ((action !== "replace" && action !== "cancelOnly") || !payment) return { action: toSettledAction(action), payment };

  const result = await monei.cancelPayment(payment.id);
  if (!("refused" in result)) {
    const canceled = { status: "CANCELED", amount: payment.amount };
    return { action: toSettledAction(decidePayAction({ invoice, payment: canceled, booking, now })), payment };
  }
  // The buyer may be confirming it now, or it just became final.
  const current = await monei.getPayment(payment.id);
  if (current.status === "PENDING") return { action: "inProgress", payment: current };
  return { action: toSettledAction(decidePayAction({ invoice, payment: current, booking, now })), payment: current };
}

/**
 * The Holded webhook drops the cached read (and counts the change) outside the lock, then answers
 * 503 while this POST holds it. Checked after the release: a change counted before it means the
 * invoice read may be stale, and the buyer must not be sent to pay it before Holded redelivers
 * the event. A change counted after this read is the open gap: its webhook may cancel the
 * payment, or answer 503 and leave it payable until Holded redelivers the event.
 */
async function redirectUnlessChanged(
  ctx: AppContext,
  { connectionId, invoiceId, payment, language, seenChanges }: PayRedirect & { connectionId: string; invoiceId: string },
) {
  const ids = { connectionId, invoiceId, paymentId: payment.id };
  try {
    const current = await ctx.invoices.get(connectionId, invoiceId);
    if (current?.holdedChanges !== seenChanges) return renderInvoiceChanged(language, ids);
  } catch (error) {
    log("critical", "pay_failed", ids, error);
    return renderPayPage(language, { kind: "unavailable" });
  }
  return redirectToPayment(payment, language);
}

async function payWithLock(ctx: AppContext, request: PayRequest): Promise<Response | PayRedirect> {
  const { connection, row, invoiceId } = request;
  const { connectionId } = connection;
  const ids = { connectionId, invoiceId, paymentId: row.paymentId };
  let language = request.language;
  const deadline = createRequestDeadline();
  try {
    const monei = await ctx.openMoneiFor(connection, deadline);
    const current = row.paymentId ? await monei.findPayment(row.paymentId) : undefined;
    const booking = row.paymentId ? await ctx.bookings.get(connectionId, row.paymentId) : undefined;
    const now = Date.now();

    // Under the lock this POST holds.
    const book = (paid: Payment) =>
      bookPayment(ctx, { connection, paymentId: paid.id, fields: readBookingFields(paid), deadline });

    const paidAction = decidePaidAction({ payment: current, booking, now });
    if (paidAction && current) {
      if (paidAction === "book") await book(current);
      return renderPayPage(language, { kind: "thanks" });
    }

    const holded = await ctx.openHoldedFor(connection, deadline);
    const read = await readPayInvoice(ctx, holded, request, now);
    if (read === "gone") {
      // The invoice is gone: its PENDING payment must not be paid.
      if (current?.status === "PENDING") await monei.cancelPayment(current.id);
      return renderPayPage(language, { kind: "nothingPending" });
    }
    if (read === "changed") return renderInvoiceChanged(language, ids);
    const { invoice, contactId } = read;
    language = read.language;

    const { action, payment } = await cancelAndDecide(monei, { invoice, payment: current, booking, now });
    switch (action) {
      case "reuse":
        if (!payment || isInChallenge(payment)) return renderPayPage(language, { kind: "inProgress" });
        return { payment, language, seenChanges: row.holdedChanges };
      case "create":
        return await createMoneiPayment(ctx, monei, { ...request, language, invoice, contactId, holded });
      case "book":
        if (payment) await book(payment);
        return renderPayPage(language, { kind: "thanks" });
      case "paid":
        return renderPayPage(language, { kind: "thanks" });
      case "nothingPending":
      case "contactMerchant":
      case "inProgress":
        return renderPayPage(language, { kind: action });
    }
  } catch (error) {
    log(error instanceof HoldedError ? "warning" : "critical", "pay_failed", ids, error);
    return renderPayPage(language, { kind: "unavailable" });
  }
}

function renderInvoiceChanged(language: PageLanguage, ids: { connectionId: string; invoiceId: string; paymentId?: string }) {
  log("info", "pay_invoice_changed", ids);
  return renderPayPage(language, { kind: "unavailable" });
}

async function createMoneiPayment(
  ctx: AppContext,
  monei: MoneiClient,
  request: PayRequest & { invoice: PayInvoice; contactId?: string; holded: HoldedClient },
): Promise<Response | PayRedirect> {
  const { connection, row, invoiceId, token, language, invoice, contactId, holded } = request;
  const { connectionId } = connection;
  // A cached invoice read has no contact, and a merchant may delete the contact of an approved
  // invoice: the hosted page asks the buyer.
  const customer = contactId ? await readCustomer(holded, contactId) : undefined;
  const payUrl = buildPayUrl(ctx.env.PUBLIC_BASE_URL, token);
  let payment: Payment;
  try {
    payment = await monei.createPayment({
      amount: invoice.pendingAmount,
      currency: "EUR",
      orderId: invoiceId,
      description: payMessages[language].describeInvoice(row.documentNumber),
      // Else MONEI's hosted page sends a buyer on a finished payment to a payment we do not track.
      autoRecover: false,
      callbackUrl: `${ctx.env.PUBLIC_BASE_URL}/api/callbacks/monei/${connectionId}`,
      completeUrl: `${payUrl}?return=1`,
      failUrl: payUrl,
      cancelUrl: payUrl,
      ...(customer && { customer }),
    });
  } catch (error) {
    if (!(error instanceof ApiException) || readMoneiHttpStatus(error) !== 400) throw error;
    // MONEI allows one successful payment per orderId, refunded or not.
    if (/has already been (?:paid|authorized)/.test(error.message)) {
      return renderPayPage(language, { kind: "contactMerchant" });
    }
    if (/is pending processing/.test(error.message)) return renderPayPage(language, { kind: "inProgress" });
    log("error", "pay_create_refused", { connectionId, invoiceId }, error);
    return renderPayPage(language, { kind: "unavailable" });
  }
  // The PAY# row is the callback's proof that we made the payment. The current payment is stored
  // even when the invoice changed meanwhile: the webhook redelivery cancels it.
  await ctx.payments.record(connectionId, payment.id, invoiceId);
  await ctx.invoices.setCurrentPayment(connectionId, invoiceId, payment.id);
  return { payment, language, seenChanges: row.holdedChanges };
}
