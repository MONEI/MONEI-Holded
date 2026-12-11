import { randomUUID } from "node:crypto";
import { DeleteItemCommand, Entity, item, number, PutItemCommand, string } from "dynamodb-toolbox";
import { isWriteConflict } from "./conflicts.ts";
import type { AppTable } from "./table.ts";

const LOCK_LEASE_SECONDS = 30;

export function createLocks(table: AppTable) {
  const entity = new Entity({
    name: "InvoiceLock",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), expiresAt: number(), owner: string() }),
  });

  async function takeKey(PK: string) {
    const key = { PK, SK: "LOCK" };
    const owner = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    try {
      await entity
        .build(PutItemCommand)
        .item({ ...key, owner, expiresAt: now + LOCK_LEASE_SECONDS })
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
  }

  async function runWithKey<T>(PK: string, run: () => Promise<T>): Promise<"held" | { value: T }> {
    const lock = await takeKey(PK);
    if (!lock) return "held";
    try {
      return { value: await run() };
    } finally {
      await lock.release();
    }
  }

  return {
    take: (connectionId: string, invoiceId: string) => takeKey(`LOCK#${connectionId}#${invoiceId}`),
    /** Runs `run` under the invoice lock and always releases it; "held" when another worker has it. */
    runWithLock: <T>(connectionId: string, invoiceId: string, run: () => Promise<T>) =>
      runWithKey(`LOCK#${connectionId}#${invoiceId}`, run),
    /**
     * Runs `run` under the connection's webhook lock: webhook setup holds it from the stale-webhook
     * clear to the stored id, and every delete of a webhook that is not the stored one takes it.
     */
    runWithWebhookLock: <T>(connectionId: string, run: () => Promise<T>) =>
      runWithKey(`LOCK#${connectionId}#WEBHOOK`, run),
  };
}
