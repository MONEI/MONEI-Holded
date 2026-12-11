import type { z } from "zod";
import type { Deadline } from "../deadline.ts";
import { formatHoldedAmount } from "../money.ts";
import {
  buildPageSchema,
  contactSchema,
  createdWebhookSchema,
  HoldedError,
  invoiceSchema,
  toHoldedError,
  treasurySchema,
  webhookSchema,
} from "./schemas.ts";

// Task 1 saw Holded calls of 4-15 s in one slow window; MONEI calls keep the default cap.
const HOLDED_CALL_MS = 12_000;
// Every change of an invoice's pending amount fires invoice.update (Task 1), so payment.* is not needed.
export const WEBHOOK_EVENTS = ["invoice.approve", "invoice.create", "invoice.update", "invoice.delete"];

/** One client per request, so its calls share the request's deadline. */
export function createHoldedClient({
  apiKey,
  baseUrl,
  userAgent,
  deadline,
}: {
  apiKey: string;
  baseUrl: string;
  userAgent: string;
  deadline: Deadline;
}) {
  async function request(method: string, path: string, body?: object) {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${baseUrl}/api/v2${path}`, {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json",
          "user-agent": userAgent,
          "x-number-format": "dot",
          "x-decimals": "2",
          ...(body && { "content-type": "application/json" }),
        },
        body: body && JSON.stringify(body),
        redirect: "error",
        signal: deadline.createSignal(HOLDED_CALL_MS),
      });
      // Read under the same signal: a reply that stalls after its headers is a timeout too.
      text = await response.text();
    } catch {
      // Timeouts and network failures; the cause may carry the request headers, so it is dropped.
      throw new HoldedError({ kind: "retryable" });
    }
    if (!response.ok) throw toHoldedError(response.status, response.headers, text);
    return { status: response.status, text };
  }

  /** A 2xx body that is not JSON or not `schema` is a Holded failure too: the caller retries it. */
  async function requestParsed<T extends z.ZodType>(schema: T, method: string, path: string, body?: object) {
    const { status, text } = await request(method, path, body);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new HoldedError({ status, kind: "retryable" });
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new HoldedError({ status, kind: "retryable" });
    return parsed.data as z.output<T>;
  }

  async function listAll<T extends z.ZodType>(path: string, item: T): Promise<z.output<T>[]> {
    const page = buildPageSchema(item);
    const items: z.output<T>[] = [];
    const seen = new Set<string>();
    let query = "";
    for (;;) {
      const result = await requestParsed(page, "GET", `${path}${query}`);
      items.push(...result.items);
      if (!result.has_more) return items;
      // Each page costs the merchant's shared monthly quota: never loop on a cursor that does not move.
      if (!result.cursor || seen.has(result.cursor)) {
        throw new TypeError(`Holded ${path} pagination returned no new cursor`);
      }
      seen.add(result.cursor);
      query = `?cursor=${encodeURIComponent(result.cursor)}`;
    }
  }

  return {
    getInvoice: (invoiceId: string) => requestParsed(invoiceSchema, "GET", `/invoices/${encodeURIComponent(invoiceId)}`),
    getContact: (contactId: string) => requestParsed(contactSchema, "GET", `/contacts/${encodeURIComponent(contactId)}`),
    // The 201 body is the invoice status before this payment, which no caller needs.
    async createInvoicePayment(invoiceId: string, payment: {
      amount: number;
      date: string;
      description: string;
      treasuryId?: string;
    }) {
      await request("POST", `/invoices/${encodeURIComponent(invoiceId)}/payments`, {
        amount: formatHoldedAmount(payment.amount),
        currency: "EUR",
        date: payment.date,
        description: payment.description,
        ...(payment.treasuryId && { treasury_id: payment.treasuryId }),
      });
    },
    listWebhooks: () => listAll("/webhooks", webhookSchema),
    getWebhook: (webhookId: string) =>
      requestParsed(webhookSchema, "GET", `/webhooks/${encodeURIComponent(webhookId)}`),
    createWebhook: (url: string) =>
      requestParsed(createdWebhookSchema, "POST", "/webhooks", { url, events: WEBHOOK_EVENTS }),
    // Holded answers 204 with no body and keeps the webhook secret (live QA, holded-api-findings).
    async restoreWebhook(webhookId: string, url: string) {
      await request("PUT", `/webhooks/${encodeURIComponent(webhookId)}`, { url, events: WEBHOOK_EVENTS });
    },
    async enableWebhook(webhookId: string) {
      await request("POST", `/webhooks/${encodeURIComponent(webhookId)}/enable`);
    },
    async deleteWebhook(webhookId: string) {
      await request("DELETE", `/webhooks/${encodeURIComponent(webhookId)}`);
    },
    listTreasuries: () => listAll("/treasury/accounts", treasurySchema),
  };
}

export type HoldedClient = ReturnType<typeof createHoldedClient>;
