import { randomUUID } from "node:crypto";
import { QueryCommand as RawQueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  $remove,
  BatchDeleteRequest,
  BatchWriteCommand,
  DeleteItemCommand,
  DeleteTransaction,
  Entity,
  executeBatchWrite,
  executeTransactWrite,
  GetItemCommand,
  item,
  map,
  number,
  PutTransaction,
  QueryCommand,
  string,
  UpdateItemCommand,
  UpdateTransaction,
} from "dynamodb-toolbox";
import { isWriteConflict } from "./conflicts.ts";
import type { AppTable } from "./table.ts";

export const modes = ["test", "live"] as const;
export type Mode = (typeof modes)[number];

export type Health = {
  webhook: "ok" | "disabled" | "missing";
  disabledAt?: number;
  holdedKey: "ok" | "invalid";
  checkedAt: number;
};

export function getConnectionPartition(connectionId: string) {
  return `CONN#${connectionId}`;
}

function getConnectionKey(connectionId: string) {
  return { PK: getConnectionPartition(connectionId), SK: "CONN" };
}

function getGuardKey(moneiAccountId: string) {
  return { PK: `ACCT#${moneiAccountId}`, SK: "CONN" };
}

const previousPrefix = "PREV#";

// Kept next to the guard, which the disconnect deletes: lists an account's earlier connections
// without reading every connection.
function getPreviousKey(moneiAccountId: string, connectionId: string) {
  return { PK: `ACCT#${moneiAccountId}`, SK: `${previousPrefix}${connectionId}` };
}

const activeConnection = {
  and: [
    { attr: "PK" as const, exists: true },
    { attr: "disconnectedAt" as const, exists: false },
  ],
};

// Disabled health keeps the time Holded disabled the webhook; any other state drops it.
function buildHealthUpdate({ webhook, disabledAt, ...rest }: Partial<Health>) {
  return {
    ...rest,
    ...(webhook && { webhook, disabledAt: webhook === "disabled" ? disabledAt : $remove() }),
  };
}

export function createConnections(table: AppTable) {
  const entity = new Entity({
    name: "Connection",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      connsPK: string().const("CONNS"),
      connectionId: string(),
      moneiAccountId: string(),
      mode: string().enum(...modes),
      moneiKey: string(),
      holdedKey: string(),
      webhookId: string().optional(),
      webhookSecret: string().optional(),
      treasuryId: string().optional(),
      health: map({
        webhook: string().enum("ok", "disabled", "missing"),
        disabledAt: number().optional(),
        holdedKey: string().enum("ok", "invalid"),
        checkedAt: number(),
      }),
      disconnectedAt: number().optional(),
      createdAt: number(),
    }),
  });
  const guard = new Entity({
    name: "AccountGuard",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), connectionId: string() }),
  });
  const previous = new Entity({
    name: "PreviousConnection",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), connectionId: string() }),
  });
  const anyItem = new Entity({
    name: "ConnectionItem",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key() }),
  });

  async function get(connectionId: string) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getConnectionKey(connectionId))
      .options({ consistent: true })
      .send();
    return Item;
  }

  return {
    get,
    async getByAccount(moneiAccountId: string) {
      const { Item } = await guard
        .build(GetItemCommand)
        .key(getGuardKey(moneiAccountId))
        .options({ consistent: true })
        .send();
      return Item && (await get(Item.connectionId));
    },
    /** The disconnected connections of a MONEI account that are not purged yet. */
    async listPrevious(moneiAccountId: string) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(previous)
        .query({ partition: `ACCT#${moneiAccountId}`, range: { beginsWith: previousPrefix } })
        .options({ consistent: true, maxPages: Infinity })
        .send();
      const connections = await Promise.all(Items.map(({ connectionId }) => get(connectionId)));
      return connections.filter(
        (connection): connection is NonNullable<typeof connection> => connection?.disconnectedAt !== undefined,
      );
    },
    async list() {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({ index: "conns", partition: "CONNS" })
        .options({ maxPages: Infinity })
        .send();
      return Items;
    },
    /** Returns the new connection id, or undefined when the MONEI account is already connected. */
    async create(fields: {
      moneiAccountId: string;
      mode: Mode;
      moneiKey: string;
      holdedKey: string;
    }) {
      const connectionId = randomUUID();
      const now = Date.now();
      try {
        await executeTransactWrite(
          entity
            .build(PutTransaction)
            .item({
              ...getConnectionKey(connectionId),
              ...fields,
              connsPK: "CONNS",
              connectionId,
              health: { webhook: "missing", holdedKey: "ok", checkedAt: now },
              createdAt: now,
            })
            .options({ condition: { attr: "PK", exists: false } }),
          guard
            .build(PutTransaction)
            .item({ ...getGuardKey(fields.moneiAccountId), connectionId })
            .options({ condition: { attr: "PK", exists: false } }),
        );
        return connectionId;
      } catch (error) {
        if (isWriteConflict(error)) return undefined;
        throw error;
      }
    },
    /**
     * A new Holded key marks the key healthy; a new webhook marks the webhook healthy.
     * Unchanged when the connection is missing or disconnected.
     */
    async update(
      connectionId: string,
      fields: {
        moneiKey?: string;
        holdedKey?: string;
        treasuryId?: string;
        webhook?: { id: string; secret: string };
      },
    ) {
      const { webhook, ...keys } = fields;
      try {
        await entity
          .build(UpdateItemCommand)
          .item({
            ...getConnectionKey(connectionId),
            ...keys,
            ...(webhook && { webhookId: webhook.id, webhookSecret: webhook.secret }),
            ...((keys.holdedKey || webhook) && {
              health: buildHealthUpdate({
                ...(keys.holdedKey && { holdedKey: "ok" }),
                ...(webhook && { webhook: "ok" }),
              }),
            }),
          })
          .options({ condition: activeConnection })
          .send();
        return "written" as const;
      } catch (error) {
        if (isWriteConflict(error)) return "unchanged" as const;
        throw error;
      }
    },
    /**
     * Writes only while the stored Holded key is still `holdedKey` (the ciphertext the check
     * used), so a late answer for a replaced key cannot mark the new key invalid.
     */
    async setHealth(connectionId: string, holdedKey: string, health: Partial<Health>) {
      try {
        await entity
          .build(UpdateItemCommand)
          .item({ ...getConnectionKey(connectionId), health: buildHealthUpdate(health) })
          .options({ condition: { attr: "holdedKey", eq: holdedKey } })
          .send();
        return "written" as const;
      } catch (error) {
        if (isWriteConflict(error)) return "unchanged" as const;
        throw error;
      }
    },
    /** Frees the MONEI account for a new connection at once; the old one keeps its rows. */
    async disconnect(connectionId: string) {
      const connection = await get(connectionId);
      if (!connection || connection.disconnectedAt !== undefined) return "unchanged" as const;
      try {
        await executeTransactWrite(
          entity
            .build(UpdateTransaction)
            .item({ ...getConnectionKey(connectionId), disconnectedAt: Date.now() })
            .options({ condition: activeConnection }),
          guard
            .build(DeleteTransaction)
            .key(getGuardKey(connection.moneiAccountId))
            .options({ condition: { attr: "connectionId", eq: connectionId } }),
          previous
            .build(PutTransaction)
            .item({ ...getPreviousKey(connection.moneiAccountId, connectionId), connectionId }),
        );
        return "written" as const;
      } catch (error) {
        if (isWriteConflict(error)) return "unchanged" as const;
        throw error;
      }
    },
    /**
     * Deletes up to `limit` items of a disconnected connection, the `CONN` item only once
     * nothing else is left.
     */
    async purgeBatch(connectionId: string, limit: number) {
      const connection = await get(connectionId);
      if (!connection) return "done" as const;
      if (connection.disconnectedAt === undefined) {
        throw new Error("Refusing to purge an active connection");
      }

      const { Items = [], LastEvaluatedKey } = await table.getDocumentClient().send(
        new RawQueryCommand({
          TableName: table.getName(),
          KeyConditionExpression: "PK = :partition",
          ExpressionAttributeValues: { ":partition": getConnectionPartition(connectionId) },
          ProjectionExpression: "PK, SK",
          ConsistentRead: true,
          Limit: limit + 1,
        }),
      );
      const keys = Items.filter(({ SK }) => SK !== "CONN")
        .slice(0, limit)
        .map(({ PK, SK }) => ({ PK: String(PK), SK: String(SK) }));
      const chunks = Array.from({ length: Math.ceil(keys.length / 25) }, (_, index) =>
        keys.slice(index * 25, index * 25 + 25),
      );
      const results = await Promise.all(
        chunks.map((chunk) =>
          executeBatchWrite(
            { maxAttempts: 5 },
            table
              .build(BatchWriteCommand)
              .requests(...chunk.map((key) => anyItem.build(BatchDeleteRequest).key(key))),
          ),
        ),
      );
      if (results.some(({ UnprocessedItems = {} }) => Object.keys(UnprocessedItems).length > 0)) {
        throw new Error("Purge left unprocessed items");
      }

      const isOnlyConnectionLeft = LastEvaluatedKey === undefined && keys.length === Items.length - 1;
      if (!isOnlyConnectionLeft) return "more" as const;
      // Before the CONN item, which a failed run needs to find this connection again.
      await previous.build(DeleteItemCommand).key(getPreviousKey(connection.moneiAccountId, connectionId)).send();
      await entity
        .build(DeleteItemCommand)
        .key(getConnectionKey(connectionId))
        .options({ condition: { attr: "disconnectedAt", exists: true } })
        .send();
      return "done" as const;
    },
  };
}
