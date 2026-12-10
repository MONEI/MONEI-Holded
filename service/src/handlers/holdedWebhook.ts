import { z } from "zod";
import type { HoldedInvoice } from "../holded/schemas.ts";
import { HoldedError } from "../holded/schemas.ts";
import { verifiesHoldedSignature } from "../holded/signature.ts";
import { log } from "../log.ts";
import { createMoneiClient } from "../monei/client.ts";
import { MoneiAuthError } from "../monei/errors.ts";
import { isFinishedUnpaid, isPayableAt } from "../pay/decide.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import type { Connection } from "./session.ts";

const connectionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const eventBody = z.object({
  id: z.string().regex(/^[a-f0-9]{24}$/),
  documentNumber: z.string().min(1).nullish(),
  isDraft: z.boolean().nullish(),
});

const respondOk = () => new Response(null, { status: 200 });
// Holded delivers the event again later.
const respondRetryLater = () => new Response(null, { status: 503 });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Holded invoice events for one connection. The body is signed, the event header is not: an
 * invoice row is written only for a body that itself says approved. Answers 2xx for every event
 * it does not need to see again, so Holded never disables the webhook over an event we ignore.
 */
export async function receiveHoldedWebhook(request: Request, ctx: AppContext, connectionId: string) {
  const connection = connectionIdPattern.test(connectionId)
    ? await ctx.connections.get(connectionId)
    : undefined;
  if (!connection || connection.disconnectedAt !== undefined) return new Response("Not found", { status: 404 });
  if (!connection.webhookSecret) return new Response(null, { status: 401 });

  const rawBody = await request.text();
  const isSigned = verifiesHoldedSignature({
    rawBody,
    header: request.headers.get("x-holded-webhook-signature"),
    secret: await ctx.secrets.decrypt(connection.webhookSecret),
  });
  if (!isSigned) return new Response(null, { status: 401 });

  const event = request.headers.get("x-holded-webhook-event");
  const body = eventBody.safeParse(parseJson(rawBody));
  if (!body.success) {
    log("warning", "holded_webhook_unreadable", { connectionId, event: event ?? undefined });
    return respondOk();
  }
  const invoiceId = body.data.id;

  if (event === "invoice.approve" || event === "invoice.create") {
    // Drafts and the sparse bodies of other events carry no approved number.
    if (body.data.isDraft === false && body.data.documentNumber) {
      await ctx.invoices.upsertFromWebhook(connectionId, invoiceId, body.data.documentNumber);
    }
    return respondOk();
  }
  if (event === "invoice.update" || event === "invoice.delete") {
    return cancelStalePayment(ctx, connection, invoiceId);
  }
  return respondOk();
}

/**
 * A PENDING payment for an amount the invoice no longer asks for must not be paid. With no
 * current payment, or one a pay POST replaces (FAILED, CANCELED, EXPIRED), a pay POST that holds
 * the lock may be creating a payment from an invoice read older than this change: answer 503, so
 * Holded delivers the event again and that redelivery sees the new payment.
 */
async function cancelStalePayment(ctx: AppContext, connection: Connection, invoiceId: string) {
  const { connectionId } = connection;
  const ids = { connectionId, invoiceId };
  const row = await ctx.invoices.get(connectionId, invoiceId);
  if (!row) return respondOk();
  await ctx.invoices.dropHoldedRead(connectionId, invoiceId);
  const paymentId = row.paymentId;

  let lock: Awaited<ReturnType<AppContext["locks"]["take"]>>;
  try {
    const deadline = createRequestDeadline();
    const monei = createMoneiClient(await ctx.secrets.decrypt(connection.moneiKey), deadline);
    const payment = paymentId ? await monei.getPayment(paymentId) : undefined;
    // Checked before the lock: the update our own booking fires arrives while the booking holds it.
    if (payment && payment.status !== "PENDING" && !isFinishedUnpaid(payment.status)) return respondOk();
    // A payment that moves on after the MONEI read is safe: MONEI refuses to cancel it.
    lock = await ctx.locks.take(connectionId, invoiceId);
    if (!lock) return respondRetryLater();
    // A pay POST that finished before the lock set another payment from an older invoice read.
    if ((await ctx.invoices.get(connectionId, invoiceId))?.paymentId !== paymentId) return respondRetryLater();
    if (payment?.status !== "PENDING" || !paymentId) return respondOk();

    let invoice: HoldedInvoice | undefined;
    try {
      invoice = await ctx.openHolded(await ctx.secrets.decrypt(connection.holdedKey), deadline).getInvoice(invoiceId);
    } catch (error) {
      if (!(error instanceof HoldedError)) throw error;
      if (error.kind === "retryable" || error.kind === "monthLimit") {
        log("warning", "holded_webhook_reread_failed", { ...ids, paymentId }, error);
        return respondRetryLater();
      }
      if (error.status !== 404) {
        log("error", "holded_webhook_reread_failed", { ...ids, paymentId }, error);
        return respondOk();
      }
    }
    if (invoice) {
      await ctx.invoices.setHoldedRead(connectionId, invoiceId, {
        pendingAmount: invoice.pendingAmount,
        currency: invoice.currency,
        status: invoice.status,
        draft: invoice.draft,
        readAt: Date.now(),
        language: invoice.language,
      });
      if (isPayableAt(invoice, payment.amount)) return respondOk();
    }

    const result = await monei.cancelPayment(paymentId);
    // A refused cancel means the buyer is confirming the old amount now; leave it.
    if ("refused" in result) log("info", "stale_payment_cancel_refused", { ...ids, paymentId });
    return respondOk();
  } catch (error) {
    if (error instanceof MoneiAuthError) {
      log("critical", "stale_payment_check_failed", { ...ids, paymentId }, error);
      return respondOk();
    }
    log("error", "stale_payment_check_failed", { ...ids, paymentId }, error);
    return respondRetryLater();
  } finally {
    await lock?.release();
  }
}
