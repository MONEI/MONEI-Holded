import { Entity, GetItemCommand, item, number, PutItemCommand, string } from "dynamodb-toolbox";
import { z } from "zod";
import { getConnectionPartition } from "./connections.ts";
import type { AppTable } from "./table.ts";

/** A MONEI payment id, as routes and callback bodies accept it. */
export const paymentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

function getPaymentKey(connectionId: string, paymentId: string) {
  return { PK: getConnectionPartition(connectionId), SK: `PAY#${paymentId}` };
}

/** A row here proves that this connection made the MONEI payment. */
export function createPayments(table: AppTable) {
  const entity = new Entity({
    name: "Payment",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), invoiceId: string(), createdAt: number() }),
  });

  return {
    async record(connectionId: string, paymentId: string, invoiceId: string) {
      await entity
        .build(PutItemCommand)
        .item({ ...getPaymentKey(connectionId, paymentId), invoiceId, createdAt: Date.now() })
        .send();
    },
    async get(connectionId: string, paymentId: string) {
      const { Item } = await entity
        .build(GetItemCommand)
        .key(getPaymentKey(connectionId, paymentId))
        .options({ consistent: true })
        .send();
      return Item && { invoiceId: Item.invoiceId, createdAt: Item.createdAt };
    },
  };
}
