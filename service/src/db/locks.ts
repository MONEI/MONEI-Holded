import { randomUUID } from "node:crypto";
import { DeleteItemCommand, Entity, item, number, PutItemCommand, string } from "dynamodb-toolbox";
import { isWriteConflict } from "./conflicts.ts";
import type { AppTable } from "./table.ts";

export function createLocks(table: AppTable) {
  const entity = new Entity({
    name: "InvoiceLock",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), expiresAt: number(), owner: string() }),
  });

  return {
    async take(connectionId: string, invoiceId: string) {
      const key = { PK: `LOCK#${connectionId}#${invoiceId}`, SK: "LOCK" };
      const owner = randomUUID();
      const now = Math.floor(Date.now() / 1000);
      try {
        await entity
          .build(PutItemCommand)
          .item({ ...key, owner, expiresAt: now + 30 })
          .options({
            condition: {
              or: [
                { attr: "PK", exists: false },
                { attr: "expiresAt", lte: now },
              ],
            },
          })
          .send();
      } catch (error) {
        if (isWriteConflict(error)) return undefined;
        throw error;
      }

      return {
        async release() {
          try {
            // A worker resuming after expiry must leave its successor's lock in place.
            await entity
              .build(DeleteItemCommand)
              .key(key)
              .options({ condition: { attr: "owner", eq: owner } })
              .send();
          } catch (error) {
            if (!isWriteConflict(error)) throw error;
          }
        },
      };
    },
  };
}
