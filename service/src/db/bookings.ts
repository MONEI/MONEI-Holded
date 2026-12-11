import {
  $add,
  $get,
  $remove,
  $set,
  Entity,
  GetItemCommand,
  item,
  list,
  number,
  PutItemCommand,
  QueryCommand,
  string,
  UpdateItemCommand,
} from "dynamodb-toolbox";
import type { Condition, FormattedItem, UpdateItemInput } from "dynamodb-toolbox";
import { isWriteConflict, writeUnlessConflict } from "./conflicts.ts";
import { getConnectionPartition } from "./connections.ts";
import type { AppTable } from "./table.ts";

// Longer than the Holded request deadline plus the time a payment takes to show on the invoice.
export const QUIET_PERIOD_MS = 2 * 60_000;
const bookingPrefix = "BOOK#";
const bookingStates = ["toBook", "booked", "failed", "skipped"] as const;

export type BookingFields = {
  invoiceId: string;
  /** Cents. */
  amount: number;
  method: string;
  /** Epoch milliseconds. */
  paidAt: number;
};

function getBookingKey(connectionId: string, paymentId: string) {
  return { PK: getConnectionPartition(connectionId), SK: `${bookingPrefix}${paymentId}` };
}

function getDuePartition(connectionId: string) {
  return `DUE#${connectionId}`;
}

// Zero-padded, so the text order of the `due` index is the time order.
function formatDueSortKey(time: number) {
  return String(time).padStart(16, "0");
}

// Only `toBook` rows carry the sparse `due` index keys; the sort key orders by due time.
function buildDue(connectionId: string, paymentId: string, nextAttemptAt: number) {
  return {
    nextAttemptAt,
    duePK: getDuePartition(connectionId),
    dueSK: `${formatDueSortKey(nextAttemptAt)}#${paymentId}`,
  };
}

const notDue = { nextAttemptAt: $remove(), duePK: $remove(), dueSK: $remove(), waitingFor: $remove() };

export function createBookings(table: AppTable) {
  const entity = new Entity({
    name: "Booking",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      invoiceId: string(),
      amount: number(),
      method: string(),
      paidAt: number(),
      state: string().enum(...bookingStates),
      holdedStatus: number().optional(),
      attempts: number(),
      postedAt: number().optional(),
      knownPaymentIds: list(string()).optional(),
      holdedPaymentId: string().optional(),
      nextAttemptAt: number().optional(),
      // Set only while a `toBook` row waits for the Holded month quota to reset (shown in the UI).
      waitingFor: string().enum("holdedQuotaReset").optional(),
      duePK: string().optional(),
      dueSK: string().optional(),
    }),
  });

  function toBooking({ SK, PK: _p, duePK: _dp, dueSK: _ds, ...booking }: FormattedItem<typeof entity>) {
    return { paymentId: SK.slice(bookingPrefix.length), ...booking };
  }

  async function update(
    connectionId: string,
    paymentId: string,
    fields: Omit<UpdateItemInput<typeof entity>, "PK" | "SK">,
    condition: Condition<typeof entity>,
  ) {
    return writeUnlessConflict(() =>
      entity
        .build(UpdateItemCommand)
        .item({ ...getBookingKey(connectionId, paymentId), ...fields })
        .options({ condition })
        .send(),
    );
  }

  const onlyToBook = { attr: "state", eq: "toBook" } as const;

  return {
    async get(connectionId: string, paymentId: string) {
      const { Item } = await entity
        .build(GetItemCommand)
        .key(getBookingKey(connectionId, paymentId))
        .options({ consistent: true })
        .send();
      return Item && toBooking(Item);
    },
    /** Creates a `toBook` row due now; never touches an existing row. */
    async markToBook(connectionId: string, paymentId: string, fields: BookingFields) {
      try {
        await entity
          .build(PutItemCommand)
          .item({
            ...getBookingKey(connectionId, paymentId),
            ...fields,
            state: "toBook",
            attempts: 0,
            ...buildDue(connectionId, paymentId, Date.now()),
          })
          .options({ condition: { attr: "PK", exists: false } })
          .send();
        return "created" as const;
      } catch (error) {
        if (isWriteConflict(error)) return "exists" as const;
        throw error;
      }
    },
    /** A refunded payment is never booked; a `booked` row stays as it is. */
    async markSkipped(connectionId: string, paymentId: string, fields: BookingFields) {
      return update(
        connectionId,
        paymentId,
        { ...fields, state: "skipped", attempts: $get("attempts", 0), ...notDue },
        { or: [{ attr: "PK", exists: false }, { not: { attr: "state", eq: "booked" } }] },
      );
    },
    /**
     * Claims the Holded POST of a `toBook` row: refused while an earlier POST is younger than
     * the quiet period. Stores the invoice's Holded payment ids seen before this POST.
     */
    async markPosted(connectionId: string, paymentId: string, knownPaymentIds: string[]) {
      const now = Date.now();
      const outcome = await update(
        connectionId,
        paymentId,
        { postedAt: now, knownPaymentIds: $set(knownPaymentIds) },
        {
          and: [
            onlyToBook,
            {
              or: [
                { attr: "postedAt", exists: false },
                { attr: "postedAt", lte: now - QUIET_PERIOD_MS },
              ],
            },
          ],
        },
      );
      return outcome === "written" ? ("claimed" as const) : ("held" as const);
    },
    async markBooked(connectionId: string, paymentId: string, holdedPaymentId?: string) {
      return update(
        connectionId,
        paymentId,
        { state: "booked", holdedPaymentId, ...notDue },
        onlyToBook,
      );
    },
    async markRetry(
      connectionId: string,
      paymentId: string,
      nextAttemptAt: number,
      {
        spendAttempt: shouldSpendAttempt,
        waitingFor,
      }: { spendAttempt: boolean; waitingFor?: "holdedQuotaReset" },
    ) {
      return update(
        connectionId,
        paymentId,
        {
          ...buildDue(connectionId, paymentId, nextAttemptAt),
          ...(shouldSpendAttempt && { attempts: $add(1) }),
          waitingFor: waitingFor ?? $remove(),
        },
        onlyToBook,
      );
    },
    async markFailed(connectionId: string, paymentId: string, holdedStatus?: number) {
      return update(
        connectionId,
        paymentId,
        { state: "failed", holdedStatus, ...notDue },
        onlyToBook,
      );
    },
    /** The merchant's Retry: a `failed` row becomes `toBook`, due now, with fresh attempts. */
    async retry(connectionId: string, paymentId: string) {
      return update(
        connectionId,
        paymentId,
        {
          state: "toBook",
          attempts: 0,
          holdedStatus: $remove(),
          waitingFor: $remove(),
          ...buildDue(connectionId, paymentId, Date.now()),
        },
        { attr: "state", eq: "failed" },
      );
    },
    /** The `toBook` and `failed` rows: not recorded in Holded yet. */
    async listUnbooked(connectionId: string) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({
          partition: getConnectionPartition(connectionId),
          range: { beginsWith: bookingPrefix },
        })
        .options({
          consistent: true,
          maxPages: Infinity,
          filters: { Booking: { attr: "state", in: ["toBook", "failed"] } },
        })
        .send();
      return Items.map(toBooking);
    },
    /** Oldest due first; only `toBook` rows are in the `due` index. */
    async listDue(connectionId: string, now: number, limit: number) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({
          index: "due",
          partition: getDuePartition(connectionId),
          range: { lt: formatDueSortKey(now + 1) },
        })
        .options({ limit })
        .send();
      return Items.map(toBooking);
    },
  };
}

export type Booking = NonNullable<Awaited<ReturnType<ReturnType<typeof createBookings>["get"]>>>;
