import {
  $add,
  $get,
  $remove,
  $set,
  boolean,
  Entity,
  GetItemCommand,
  item,
  map,
  number,
  QueryCommand,
  string,
  UpdateItemCommand,
} from "dynamodb-toolbox";
import { writeUnlessConflict } from "./conflicts.ts";
import { getConnectionPartition } from "./connections.ts";
import type { AppTable } from "./table.ts";

const invoicePrefix = "INV#";

/** The invoice fields a Holded read caches; amounts in cents. */
type HoldedReadFields = {
  pendingAmount: number;
  currency: string;
  status: string;
  draft: boolean;
  language?: string;
};

function getInvoiceKey(connectionId: string, invoiceId: string) {
  return { PK: getConnectionPartition(connectionId), SK: `${invoicePrefix}${invoiceId}` };
}

function getApprovedPartition(connectionId: string) {
  return `APPROVED#${connectionId}`;
}

const existingInvoice = { attr: "PK" as const, exists: true };

export function createInvoices(table: AppTable) {
  const entity = new Entity({
    name: "Invoice",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      documentNumber: string(),
      language: string().optional(),
      paymentId: string().optional(),
      // Holded change events seen. A cached read is written only when none arrived after the
      // writer read the row: its Holded read may predate the change.
      holdedChanges: number().optional(),
      holded: map({
        pendingAmount: number(),
        currency: string(),
        status: string(),
        draft: boolean(),
        readAt: number(),
      }).optional(),
      approvedAt: number(),
      // `approved` index keys; the zero-padded sort key orders by approval time.
      approvedPK: string(),
      approvedSK: string(),
    }),
  });

  async function updateExisting(
    connectionId: string,
    invoiceId: string,
    fields: { language?: string; paymentId?: string; holded?: (HoldedReadFields & { readAt: number }) | "drop" },
    changeCondition?: { attr: "holdedChanges"; exists: false } | { attr: "holdedChanges"; eq: number },
  ) {
    const isDrop = fields.holded === "drop";
    return writeUnlessConflict(() =>
      entity
        .build(UpdateItemCommand)
        .item({
          ...getInvoiceKey(connectionId, invoiceId),
          ...fields,
          holded: fields.holded === "drop" ? $remove() : fields.holded && $set(fields.holded),
          ...(isDrop && { holdedChanges: $add(1) }),
        })
        .options({ condition: changeCondition ? { and: [existingInvoice, changeCondition] } : existingInvoice })
        .send(),
    );
  }

  return {
    async get(connectionId: string, invoiceId: string) {
      const { Item } = await entity
        .build(GetItemCommand)
        .key(getInvoiceKey(connectionId, invoiceId))
        .options({ consistent: true })
        .send();
      return Item;
    },
    /**
     * Holded sends approve events in either order and may send them twice, so this writes only
     * the fields the webhook owns and keeps the first approval time.
     */
    async upsertFromWebhook(connectionId: string, invoiceId: string, documentNumber: string) {
      const now = Date.now();
      await entity
        .build(UpdateItemCommand)
        .item({
          ...getInvoiceKey(connectionId, invoiceId),
          documentNumber,
          approvedAt: $get("approvedAt", now),
          approvedPK: getApprovedPartition(connectionId),
          approvedSK: $get("approvedSK", `${String(now).padStart(16, "0")}#${invoiceId}`),
        })
        .send();
    },
    /**
     * Caches a Holded read. `seenChanges` is the row's `holdedChanges` as the caller read it
     * before its Holded read; after a change event since then, nothing is written.
     */
    async setHoldedRead(
      connectionId: string,
      invoiceId: string,
      { invoice, seenChanges }: { invoice: HoldedReadFields; seenChanges: number | undefined },
    ) {
      const { pendingAmount, currency, status, draft, language } = invoice;
      return updateExisting(
        connectionId,
        invoiceId,
        { language, holded: { pendingAmount, currency, status, draft, readAt: Date.now() } },
        seenChanges === undefined
          ? { attr: "holdedChanges", exists: false }
          : { attr: "holdedChanges", eq: seenChanges },
      );
    },
    /** A Holded change event or a booking makes the cached read stale; the next pay POST reads Holded again. */
    async dropHoldedRead(connectionId: string, invoiceId: string) {
      return updateExisting(connectionId, invoiceId, { holded: "drop" });
    },
    async setCurrentPayment(connectionId: string, invoiceId: string, paymentId: string) {
      return updateExisting(connectionId, invoiceId, { paymentId });
    },
    /** Latest approved first: what the merchant just approved is what they need a link for. */
    async listLatestApproved(connectionId: string, limit: number) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({ index: "approved", partition: getApprovedPartition(connectionId) })
        .options({ reverse: true, limit })
        .send();
      return Items.map(({ PK: _partition, SK, approvedPK: _approvedPartition, approvedSK: _approvedSort, ...invoice }) => ({
        invoiceId: SK.slice(invoicePrefix.length),
        ...invoice,
      }));
    },
    /** Newest first: Holded invoice ids are ObjectIds, which start with their creation time. */
    async listRecent(connectionId: string, limit: number) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({
          partition: getConnectionPartition(connectionId),
          range: { beginsWith: invoicePrefix },
        })
        .options({ consistent: true, reverse: true, limit })
        .send();
      return Items.map(({ PK: _partition, SK, ...invoice }) => ({
        invoiceId: SK.slice(invoicePrefix.length),
        ...invoice,
      }));
    },
  };
}

export type Invoice = NonNullable<Awaited<ReturnType<ReturnType<typeof createInvoices>["get"]>>>;
