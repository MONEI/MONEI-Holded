import { DeleteItemCommand, Entity, item, number, PutItemCommand, string } from "dynamodb-toolbox";
import { isWriteConflict } from "./conflicts.ts";
import { type Mode, modes } from "./connections.ts";
import type { AppTable } from "./table.ts";

export const CONNECT_STATE_LIFETIME_SECONDS = 10 * 60;

function getStateKey(state: string) {
  return { PK: `STATE#${state}`, SK: "STATE" };
}

/** A new connection carries the encrypted Holded key; a Reconnect carries its connection id. */
export type ConnectStateFields = {
  mode: Mode;
  verifier: string;
  nonceHash: string;
} & ({ holdedKey: string; connectionId?: undefined } | { connectionId: string; holdedKey?: undefined });

export function createConnectStates(table: AppTable) {
  const entity = new Entity({
    name: "ConnectState",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      holdedKey: string().optional(),
      connectionId: string().optional(),
      mode: string().enum(...modes),
      verifier: string(),
      nonceHash: string(),
      expiresAt: number(),
    }),
  });

  return {
    async create(state: string, fields: ConnectStateFields) {
      await entity
        .build(PutItemCommand)
        .item({
          ...getStateKey(state),
          ...fields,
          expiresAt: Math.floor(Date.now() / 1000) + CONNECT_STATE_LIFETIME_SECONDS,
        })
        .options({ condition: { attr: "PK", exists: false } })
        .send();
    },
    /** Returns the state once, only to the browser holding its nonce and before it expires. */
    async consume(state: string, nonceHash: string) {
      try {
        const { Attributes } = await entity
          .build(DeleteItemCommand)
          .key(getStateKey(state))
          .options({
            returnValues: "ALL_OLD",
            condition: {
              and: [
                { attr: "nonceHash", eq: nonceHash },
                { attr: "expiresAt", gt: Math.floor(Date.now() / 1000) },
              ],
            },
          })
          .send();
        return Attributes;
      } catch (error) {
        if (isWriteConflict(error)) return undefined;
        throw error;
      }
    },
  };
}

export type ConnectAttempt = NonNullable<Awaited<ReturnType<ReturnType<typeof createConnectStates>["consume"]>>>;
