import { ApiException, type Payment, type PaymentCustomer } from "@monei-js/node-sdk";
import { z } from "zod";
import { bookPayment, readBookingFields } from "../booking/book.ts";
import type { Deadline } from "../deadline.ts";
import type { HoldedClient } from "../holded/client.ts";
import type { HoldedContact } from "../holded/schemas.ts";
import { HoldedError } from "../holded/schemas.ts";
import { type PageLanguage, pickPageLanguage } from "../language.ts";
import { log } from "../log.ts";
import { createMoneiClient, type MoneiClient } from "../monei/client.ts";
import { MoneiAuthError, readMoneiHttpStatus } from "../monei/errors.ts";
import { decidePaidAction, decidePayAction, isPaidStatus, type PayInvoice } from "../pay/decide.ts";
import { payMessages } from "../pay/messages.ts";
import { renderPayPage } from "../pay/pages.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import type { Connection } from "./session.ts";

// Bounds the Holded reads that presses of "Pagar" (by anyone with the link) can cause.
const HOLDED_READ_TTL_MS = 5 * 60_000;
const email = z.email();

type InvoiceRow = NonNullable<Awaited<ReturnType<AppContext["invoices"]["get"]>>>;

export function buildPayUrl(ctx: AppContext, token: string) {
  return `${ctx.env.PUBLIC_BASE_URL}/api/pay/${token}`;
}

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
    if (error instanceof HoldedError && error.status === 404) return undefined;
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

/** Books a paid payment unless another request holds the invoice lock: the callback or the sweep books it then. */
async function bookWithLock(ctx: AppContext, connection: Connection, payment: Payment, deadline: Deadline) {
  const fields = readBookingFields(payment);
  if (!fields) return;
  const lock = await ctx.locks.take(connection.connectionId, fields.invoiceId);
  if (!lock) return;
  try {
    await bookPayment(ctx, { connection, paymentId: payment.id, fields, deadline });
  } finally {
    await lock.release();
  }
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
    formAction: buildPayUrl(ctx, token),
  });
}

/**
 * The buyer back from MONEI. Works on a disconnected connection too: a buyer who just paid never
 * sees "Enlace no válido". Undefined means the pay page.
 */
async function readReturnPage(ctx: AppContext, connection: Connection, row: InvoiceRow, language: PageLanguage) {
  const { connectionId } = connection;
  const paymentId = row.paymentId;
  if (!paymentId) return undefined;
  try {
    const deadline = createRequestDeadline();
    const monei = createMoneiClient(await ctx.secrets.decrypt(connection.moneiKey), deadline);
    const payment = await monei.getPayment(paymentId);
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

  const lock = await ctx.locks.take(connectionId, invoiceId);
  if (!lock) {
    const row = await ctx.invoices.get(connectionId, invoiceId);
    return renderPayPage(pickPageLanguage({ invoiceLanguage: row?.language, acceptLanguage }), {
      kind: "inProgress",
    });
  }
  try {
    // Read under the lock: the Holded webhook relies on it to see a payment this POST creates.
    const connection = await ctx.connections.get(connectionId);
    const row = connection ? await ctx.invoices.get(connectionId, invoiceId) : undefined;
    const language = pickPageLanguage({ invoiceLanguage: row?.language, acceptLanguage });
    if (!connection || connection.disconnectedAt !== undefined || !row) {
      return renderPayPage(language, { kind: "invalid" });
    }
    return await payWithLock(ctx, { connection, row, invoiceId, token, acceptLanguage, language });
  } finally {
    await lock.release();
  }
}

type PayRequest = {
  connection: Connection;
  row: InvoiceRow;
  invoiceId: string;
  token: string;
  acceptLanguage: string | null;
  language: PageLanguage;
};

async function payWithLock(ctx: AppContext, request: PayRequest) {
  const { connection, row, invoiceId } = request;
  const { connectionId } = connection;
  const ids = { connectionId, invoiceId, paymentId: row.paymentId };
  let language = request.language;
  const deadline = createRequestDeadline();
  try {
    const monei = createMoneiClient(await ctx.secrets.decrypt(connection.moneiKey), deadline);
    let payment = row.paymentId ? await monei.getPayment(row.paymentId) : undefined;
    const booking = row.paymentId ? await ctx.bookings.get(connectionId, row.paymentId) : undefined;
    const now = Date.now();

    // Under the lock this POST holds.
    const book = (paid: Payment) =>
      bookPayment(ctx, { connection, paymentId: paid.id, fields: readBookingFields(paid), deadline });

    const paidAction = decidePaidAction({ payment, booking, now });
    if (paidAction && payment) {
      if (paidAction === "book") await book(payment);
      return renderPayPage(language, { kind: "thanks" });
    }

    const holded = ctx.openHolded(await ctx.secrets.decrypt(connection.holdedKey), deadline);
    let invoice: PayInvoice;
    let contactId: string | undefined;
    if (row.holded && now - row.holded.readAt < HOLDED_READ_TTL_MS) {
      invoice = row.holded;
    } else {
      try {
        const read = await holded.getInvoice(invoiceId);
        invoice = read;
        contactId = read.contactId;
        await ctx.invoices.setHoldedRead(connectionId, invoiceId, { invoice: read, seenChanges: row.holdedChanges });
        language = pickPageLanguage({ invoiceLanguage: read.language, acceptLanguage: request.acceptLanguage });
      } catch (error) {
        if (!(error instanceof HoldedError) || error.status !== 404) throw error;
        // The invoice is gone: its PENDING payment must not be paid.
        if (payment?.status === "PENDING") await monei.cancelPayment(payment.id);
        return renderPayPage(language, { kind: "nothingPending" });
      }
    }

    let action = decidePayAction({ invoice, payment, booking, now });
    if ((action === "replace" || action === "cancelOnly") && payment) {
      const result = await monei.cancelPayment(payment.id);
      if ("refused" in result) {
        // The buyer may be confirming it now, or it just became final.
        payment = await monei.getPayment(payment.id);
        if (payment.status === "PENDING") return renderPayPage(language, { kind: "inProgress" });
        action = decidePayAction({ invoice, payment, booking, now });
      } else {
        action = decidePayAction({ invoice, payment: { status: "CANCELED", amount: payment.amount }, booking, now });
      }
    }

    switch (action) {
      case "reuse":
        return payment ? redirectToPayment(payment, language) : renderPayPage(language, { kind: "inProgress" });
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
      default:
        // replace and cancelOnly were turned into another action above.
        return renderPayPage(language, { kind: "inProgress" });
    }
  } catch (error) {
    log(error instanceof HoldedError ? "warning" : "critical", "pay_failed", ids, error);
    return renderPayPage(language, { kind: "unavailable" });
  }
}

async function createMoneiPayment(
  ctx: AppContext,
  monei: MoneiClient,
  {
    connection,
    row,
    invoiceId,
    token,
    language,
    invoice,
    contactId,
    holded,
  }: PayRequest & { invoice: PayInvoice; contactId?: string; holded: HoldedClient },
) {
  const { connectionId } = connection;
  // A cached invoice read has no contact, and a merchant may delete the contact of an approved
  // invoice: the hosted page asks the buyer.
  const customer = contactId ? await readCustomer(holded, contactId) : undefined;
  const payUrl = buildPayUrl(ctx, token);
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
  // The PAY# row is the callback's proof that we made the payment.
  await ctx.payments.record(connectionId, payment.id, invoiceId);
  await ctx.invoices.setCurrentPayment(connectionId, invoiceId, payment.id);
  return redirectToPayment(payment, language);
}
