import { z } from "zod";
import { parseHoldedAmount } from "../money.ts";

export type HoldedErrorKind = "monthLimit" | "retryable" | "unauthorized" | "refused";

/** A Holded failure, reduced to what callers act on. Never holds the response body or headers. */
export class HoldedError extends Error {
  override name = "HoldedError";
  /** HTTP status; absent for a timeout or a network failure. */
  readonly status?: number;
  readonly kind: HoldedErrorKind;
  /** Epoch ms when a month 429 ends. */
  readonly retryAt?: number;
  /** The missing scope a 403 names (`sales:invoices.write`). */
  readonly scope?: string;
  /** The event another webhook of the Holded account holds (409 on webhook create). */
  readonly event?: string;

  constructor(details: {
    status?: number;
    kind: HoldedErrorKind;
    retryAt?: number;
    scope?: string;
    event?: string;
  }) {
    super(`Holded request failed (${details.status ?? "no response"}, ${details.kind})`);
    this.status = details.status;
    this.kind = details.kind;
    this.retryAt = details.retryAt;
    this.scope = details.scope;
    this.event = details.event;
  }
}

export const holdedUnavailableMessage = "Holded is not available right now. Try again later.";

export function isHoldedNotFound(error: unknown): error is HoldedError {
  return error instanceof HoldedError && error.status === 404;
}

/** An outage or a quota that ends: the same call may work later. */
export function isHoldedTransient(error: unknown): error is HoldedError {
  return error instanceof HoldedError && (error.kind === "retryable" || error.kind === "monthLimit");
}

const errorBody = z.object({ detail: z.string().optional(), message: z.string().optional() });
const missingScope = /^Insufficient permissions: ([\w:.-]+) required\.$/;
const takenEvent = /already has a webhook subscribed to event "([\w.]+)"/;

// Only a time in the future: a past reset (clock skew, or a delta and not a Unix time) would
// make a booking retry the month block on every sweep, spending no attempt.
function readRetryAt(headers: Headers, now: number) {
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (headers.get("x-ratelimit-reset") && Number.isFinite(reset) && reset * 1000 > now) return reset * 1000;
  const retryAfter = Number(headers.get("retry-after"));
  if (headers.get("retry-after") && Number.isFinite(retryAfter) && retryAfter > 0) {
    return now + retryAfter * 1000;
  }
  return undefined;
}

function parseErrorBody(text: string) {
  try {
    return errorBody.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export function toHoldedError(status: number, headers: Headers, text: string) {
  if (status === 429) {
    // The window decides: retrying a month 429 before the reset only spends attempts.
    return headers.get("x-ratelimit-window") === "month"
      ? new HoldedError({ status, kind: "monthLimit", retryAt: readRetryAt(headers, Date.now()) })
      : new HoldedError({ status, kind: "retryable" });
  }
  if (status >= 500) return new HoldedError({ status, kind: "retryable" });
  if (status === 401) return new HoldedError({ status, kind: "unauthorized" });

  const body = parseErrorBody(text);
  return new HoldedError({
    status,
    kind: "refused",
    scope: status === 403 ? body?.detail?.match(missingScope)?.[1] : undefined,
    event: status === 409 ? body?.message?.match(takenEvent)?.[1] : undefined,
  });
}

// An issue, not the parser's RangeError: the client turns a failed parse into a retryable HoldedError.
const amount = z.string().transform((value, ctx) => {
  try {
    return parseHoldedAmount(value);
  } catch {
    ctx.addIssue({ code: "custom", message: "Expected a Holded amount" });
    return z.NEVER;
  }
});

export const invoiceSchema = z
  .object({
    id: z.string(),
    document_number: z.string().nullable(),
    contact_id: z.string().nullable(),
    currency: z.string(),
    language: z.string().nullable(),
    // Kept as text: an unknown status must not block the read that books money already received.
    status: z.string(),
    // The spec allows null; no response has shown it. An approved invoice has a number.
    draft: z.boolean().nullish(),
    payments_pending: amount,
    payments_detail: z.array(z.object({ id: z.string(), amount })),
  })
  .transform((invoice) => ({
    id: invoice.id,
    documentNumber: invoice.document_number ?? undefined,
    contactId: invoice.contact_id ?? undefined,
    currency: invoice.currency,
    language: invoice.language ?? undefined,
    status: invoice.status,
    draft: invoice.draft ?? invoice.document_number === null,
    pendingAmount: invoice.payments_pending,
    payments: invoice.payments_detail,
  }));

export const contactSchema = z
  .object({ name: z.string().nullish(), email: z.string().nullish() })
  .transform((contact) => ({ name: contact.name ?? undefined, email: contact.email ?? undefined }));

export const webhookSchema = z
  .object({
    id: z.string(),
    url: z.string(),
    events: z.array(z.string()),
    enabled: z.boolean(),
    disable: z.object({ at: z.string().nullish() }).nullish(),
  })
  .transform((webhook) => {
    const disabledAt = webhook.disable?.at ? Date.parse(webhook.disable.at) : Number.NaN;
    return {
      id: webhook.id,
      url: webhook.url,
      events: webhook.events,
      enabled: webhook.enabled,
      disabledAt: Number.isNaN(disabledAt) ? undefined : disabledAt,
    };
  });

export const createdWebhookSchema = z.object({ id: z.string(), secret: z.string().min(1) });

export const treasurySchema = z.object({ id: z.string(), name: z.string() });

export function buildPageSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), cursor: z.string().nullable(), has_more: z.boolean() });
}

export type HoldedInvoice = z.output<typeof invoiceSchema>;
export type HoldedContact = z.output<typeof contactSchema>;
export type HoldedWebhook = z.output<typeof webhookSchema>;
export type HoldedTreasury = z.output<typeof treasurySchema>;
