import {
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
import { isWriteConflict } from "./conflicts.ts";
import { getConnectionPartition } from "./connections.ts";
import type { AppTable } from "./table.ts";

const invoicePrefix = "INV#";

/** The last Holded read of the invoice; amounts in cents. */
export type HoldedRead = {
  pendingAmount: number;
  currency: string;
  status: string;
  draft: boolean;
  readAt: number;
};

function getInvoiceKey(connectionId: string, invoiceId: string) {
  return { PK: getConnectionPartition(connectionId), SK: `${invoicePrefix}${invoiceId}` };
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
      holded: map({
        pendingAmount: number(),
        currency: string(),
        status: string(),
        draft: boolean(),
        readAt: number(),
      }).optional(),
      approvedAt: number(),
    }),
  });

  async function updateExisting(
    connectionId: string,
    invoiceId: string,
    fields: { language?: string; paymentId?: string; holded?: HoldedRead | "drop" },
  ) {
    try {
      await entity
        .build(UpdateItemCommand)
        .item({
          ...getInvoiceKey(connectionId, invoiceId),
          ...fields,
          holded: fields.holded === "drop" ? $remove() : fields.holded && $set(fields.holded),
        })
        .options({ condition: existingInvoice })
        .send();
      return "written" as const;
    } catch (error) {
      if (isWriteConflict(error)) return "unchanged" as const;
      throw error;
    }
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
      await entity
        .build(UpdateItemCommand)
        .item({
          ...getInvoiceKey(connectionId, invoiceId),
          documentNumber,
          approvedAt: $get("approvedAt", Date.now()),
        })
        .send();
    },
    async setHoldedRead(
      connectionId: string,
      invoiceId: string,
      { language, ...holded }: HoldedRead & { language?: string },
    ) {
      return updateExisting(connectionId, invoiceId, { holded, language });
    },
    /** A Holded change event makes the cached read stale; the next pay POST reads Holded again. */
    async dropHoldedRead(connectionId: string, invoiceId: string) {
      return updateExisting(connectionId, invoiceId, { holded: "drop" });
    },
    async setCurrentPayment(connectionId: string, invoiceId: string, paymentId: string) {
      return updateExisting(connectionId, invoiceId, { paymentId });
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
