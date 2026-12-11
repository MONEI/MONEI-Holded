import { BatchWriteCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import { createBookings } from "../../src/db/bookings.ts";
import { createConnections } from "../../src/db/connections.ts";
import { createInvoices } from "../../src/db/invoices.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const client = table.getDocumentClient();
const connections = createConnections(table);
const invoices = createInvoices(table);
const bookings = createBookings(table);

const keys = { mode: "test", moneiKey: "enc-monei", holdedKey: "enc-holded-1" } as const;
const booking = { invoiceId: "6b1ae08e8f2124474a0fda3b", amount: 12100, method: "card", paidAt: 1 };

async function connect(moneiAccountId: string) {
  const connectionId = await connections.create({ ...keys, moneiAccountId });
  if (!connectionId) throw new Error("Connection was not created");
  return connectionId;
}

async function countPartition(partition: string) {
  const { Count } = await client.send(
    new QueryCommand({
      TableName: table.getName(),
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": partition },
      ConsistentRead: true,
      Select: "COUNT",
    }),
  );
  return Count;
}

describe("connections", () => {
  it("allows one active connection per MONEI account and frees it on disconnect", async () => {
    const first = await connect("acct-reconnect");
    expect(await connections.create({ ...keys, moneiAccountId: "acct-reconnect" })).toBeUndefined();

    expect(await connections.disconnect(first)).toBe("written");
    const second = await connect("acct-reconnect");

    expect((await connections.getByAccount("acct-reconnect"))?.connectionId).toBe(second);
    expect((await connections.get(first))?.disconnectedAt).toEqual(expect.any(Number));
    // A repeated disconnect of the old connection must not free the new connection's account.
    expect(await connections.disconnect(first)).toBe("unchanged");
    expect((await connections.getByAccount("acct-reconnect"))?.connectionId).toBe(second);
  });

  it("purges a disconnected connection in batches and deletes the CONN item last", async () => {
    const connectionId = await connect("acct-purge");
    await expect(connections.purgeBatch(connectionId, 500)).rejects.toThrow("Refusing to purge an active connection");
    expect(await connections.get(connectionId)).toMatchObject({ connectionId });
    await connections.disconnect(connectionId);

    // 600 items sort before CONN and 600 after, so the CONN item sits mid-partition.
    const items = Array.from({ length: 1200 }, (_, index) => ({
      PK: `CONN#${connectionId}`,
      SK: `${index < 600 ? "BOOK#" : "INV#"}${String(index).padStart(4, "0")}`,
    }));
    await Promise.all(
      Array.from({ length: items.length / 25 }, (_, index) =>
        client.send(
          new BatchWriteCommand({
            RequestItems: {
              [table.getName()]: items
                .slice(index * 25, index * 25 + 25)
                .map((Item) => ({ PutRequest: { Item } })),
            },
          }),
        ),
      ),
    );

    const results: string[] = [];
    for (let call = 0; call < 5 && results.at(-1) !== "done"; call += 1) {
      results.push(await connections.purgeBatch(connectionId, 500));
      if (results.at(-1) === "more") expect(await connections.get(connectionId)).toBeDefined();
    }

    expect(results).toEqual(["more", "more", "done"]);
    expect(await countPartition(`CONN#${connectionId}`)).toBe(0);
    // The account's "Previous connection" entry goes with it.
    expect(await countPartition("ACCT#acct-purge")).toBe(0);
  }, 120_000);

  it("ignores a health result for a Holded key that was replaced meanwhile", async () => {
    const connectionId = await connect("acct-health");
    await connections.update(connectionId, { holdedKey: "enc-holded-2" });

    expect(await connections.setHealth(connectionId, "enc-holded-1", { holdedKey: "invalid" })).toBe(
      "unchanged",
    );
    expect((await connections.get(connectionId))?.health.holdedKey).toBe("ok");
    expect(await connections.setHealth(connectionId, "enc-holded-2", { holdedKey: "invalid" })).toBe(
      "written",
    );
    expect((await connections.get(connectionId))?.health.holdedKey).toBe("invalid");
  });

  it("clears the disabled warning when a new webhook is stored", async () => {
    const connectionId = await connect("acct-webhook");
    await connections.setHealth(connectionId, "enc-holded-1", {
      webhook: "disabled",
      disabledAt: 1_765_000_000_000,
    });

    await connections.update(connectionId, { webhook: { id: "webhook-2", secret: "enc-secret" } });

    const { health } = (await connections.get(connectionId)) ?? {};
    expect(health).toEqual({ webhook: "ok", holdedKey: "ok", checkedAt: expect.any(Number) });
  });
});

it("keeps the current payment and language when an approve event comes again", async () => {
  await invoices.upsertFromWebhook("conn-inv", "inv-1", "F-2026-001");
  await invoices.setCurrentPayment("conn-inv", "inv-1", "pay-1");
  await invoices.setHoldedRead("conn-inv", "inv-1", {
    invoice: { pendingAmount: 12100, currency: "eur", status: "pending", draft: false, language: "fr" },
    seenChanges: undefined,
  });

  await invoices.upsertFromWebhook("conn-inv", "inv-1", "F-2026-001");

  expect(await invoices.get("conn-inv", "inv-1")).toMatchObject({
    paymentId: "pay-1",
    language: "fr",
  });
});

describe("bookings", () => {
  it("never re-arms a failed booking when a callback replays", async () => {
    await bookings.markToBook("conn-replay", "pay-failed", booking);
    await bookings.markFailed("conn-replay", "pay-failed", 422);

    expect(await bookings.markToBook("conn-replay", "pay-failed", booking)).toBe("exists");
    expect(await bookings.get("conn-replay", "pay-failed")).toMatchObject({
      state: "failed",
      holdedStatus: 422,
    });
  });

  it("skips a toBook booking but keeps a booked one", async () => {
    await bookings.markToBook("conn-skip", "pay-booked", booking);
    await bookings.markBooked("conn-skip", "pay-booked", "holded-payment");
    await bookings.markToBook("conn-skip", "pay-waiting", booking);

    expect(await bookings.markSkipped("conn-skip", "pay-booked", booking)).toBe("unchanged");
    expect(await bookings.markSkipped("conn-skip", "pay-waiting", booking)).toBe("written");

    expect((await bookings.get("conn-skip", "pay-booked"))?.state).toBe("booked");
    expect((await bookings.get("conn-skip", "pay-waiting"))?.state).toBe("skipped");
  });

  it("lets only one worker claim the Holded POST until the quiet period ends", async () => {
    await bookings.markToBook("conn-claim", "pay-claim", booking);

    expect(await bookings.markPosted("conn-claim", "pay-claim", ["holded-1"])).toBe("claimed");
    expect(await bookings.markPosted("conn-claim", "pay-claim", ["holded-1"])).toBe("held");

    await client.send(
      new UpdateCommand({
        TableName: table.getName(),
        Key: { PK: "CONN#conn-claim", SK: "BOOK#pay-claim" },
        UpdateExpression: "SET postedAt = :past",
        ExpressionAttributeValues: { ":past": Date.now() - 2 * 60_000 - 1_000 },
      }),
    );
    expect(await bookings.markPosted("conn-claim", "pay-claim", ["holded-1", "holded-2"])).toBe(
      "claimed",
    );
    expect((await bookings.get("conn-claim", "pay-claim"))?.knownPaymentIds).toEqual([
      "holded-1",
      "holded-2",
    ]);
  });

  it("lists only this connection's toBook rows that are due now, and its unbooked rows", async () => {
    for (const paymentId of ["pay-due", "pay-later", "pay-booked", "pay-failed", "pay-skipped"]) {
      await bookings.markToBook("conn-due", paymentId, booking);
    }
    await bookings.markRetry("conn-due", "pay-later", Date.now() + 60_000, { spendAttempt: true });
    await bookings.markBooked("conn-due", "pay-booked");
    await bookings.markFailed("conn-due", "pay-failed", 400);
    await bookings.markSkipped("conn-due", "pay-skipped", booking);
    await bookings.markToBook("conn-other", "pay-other", booking);

    const due = await bookings.listDue("conn-due", Date.now(), 20);

    expect(due.map(({ paymentId }) => paymentId)).toEqual(["pay-due"]);
    const open = await bookings.listUnbooked("conn-due");
    expect(open.map(({ paymentId }) => paymentId).sort()).toEqual([
      "pay-due",
      "pay-failed",
      "pay-later",
    ]);
  });
});
