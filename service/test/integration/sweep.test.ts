import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { afterEach, describe, expect, it } from "vitest";
import type { BookingFields } from "../../src/db/bookings.ts";
import { createLocks } from "../../src/db/locks.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { runSweep } from "../../src/handlers/sweep.ts";
import { buildOurUrl, holded, moneiApi, readFixture, testEnv } from "./apiServer.ts";
import {
  buildPayment,
  createdAt,
  invoiceId,
  mockBookingPost,
  mockInvoice,
  mockPayment,
  now,
  paymentId,
  recordOtherHoldedCalls,
  usePaidInvoice,
} from "./paidInvoice.ts";

const { table, connections, bookings, seedConnection, seedPaidInvoice, readLogLevels } = usePaidInvoice();
const ctx = createAppContext(testEnv, table);

const day = 24 * 60 * 60_000;
const fields: BookingFields = { invoiceId, amount: 12100, method: "card", paidAt: createdAt * 1000 };
const webhookId = "6b1afc81015b19f36f0adc75";
const healthKey = "holded-health-key";

// The sweep lists every connection of the table: each test starts from an empty one.
afterEach(async () => {
  for (const { connectionId } of await connections.list()) {
    await connections.disconnect(connectionId);
    while ((await connections.purgeBatch(connectionId, 500)) === "more");
  }
});

/** Writes fields of a connection item directly: the sweep reads ages the API cannot set. */
async function patchConnection(connectionId: string, values: { disconnectedAt?: number; checkedAt?: number }) {
  const names = Object.keys(values) as (keyof typeof values)[];
  await table.getDocumentClient().send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: `CONN#${connectionId}`, SK: "CONN" },
      UpdateExpression: `SET ${names.map((name) => (name === "checkedAt" ? "health.checkedAt = :checkedAt" : `${name} = :${name}`)).join(", ")}`,
      ExpressionAttributeValues: Object.fromEntries(names.map((name) => [`:${name}`, values[name]])),
    }),
  );
}

describe("due bookings", () => {
  it("books a due toBook row once", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, fields);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const posts = mockBookingPost();

    await runSweep(ctx);

    expect(posts).toHaveLength(1);
    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
  });

  it("skips a row that is not due yet", async () => {
    const { connectionId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, fields);
    await bookings.markRetry(connectionId, paymentId, now + 60_000, { spendAttempt: true });
    const otherCalls = recordOtherHoldedCalls();

    await runSweep(ctx);

    expect(otherCalls).toEqual([]);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ state: "toBook", attempts: 1 });
  });

  it("leaves a due row for later while its invoice lock is held", async () => {
    const { connectionId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, fields);
    const lock = await createLocks(table).take(connectionId, invoiceId);
    const otherCalls = recordOtherHoldedCalls();

    await runSweep(ctx);

    await lock?.release();
    expect(otherCalls).toEqual([]);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ state: "toBook", attempts: 0 });
  });

  it("books connection B's due row while connection A has 30 due rows, and tries only 20 of A's", async () => {
    const a = await seedConnection({ holdedKey: "holded-backlog-key" });
    for (let index = 0; index < 30; index++) {
      await bookings.markToBook(a.connectionId, `backlog-${index}`, { ...fields, invoiceId: `backlog-invoice-${index}` });
    }
    holded("holded-backlog-key").persist().get(/^\/api\/v2\/invoices\//).reply(503, {});
    const b = await seedPaidInvoice();
    await bookings.markToBook(b.connectionId, paymentId, fields);
    mockPayment(buildPayment(b.moneiAccountId));
    mockInvoice();
    const posts = mockBookingPost();

    await runSweep(ctx);

    expect(posts).toHaveLength(1);
    const backlog = await bookings.listUnbooked(a.connectionId);
    expect(backlog.filter(({ attempts }) => attempts === 1)).toHaveLength(20);
    expect(backlog.filter(({ attempts }) => attempts === 0)).toHaveLength(10);
  });

  // The one alarm reads critical lines only: a revoked MONEI key must reach it.
  it("logs a MONEI key refusal during a booking at critical level for an active connection", async () => {
    const { connectionId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, fields);
    mockInvoice();
    nock(moneiApi).get(`/v1/payments/${paymentId}`).reply(401, { status: "ERROR", statusCode: 401, message: "Unauthorized" });

    await runSweep(ctx);

    expect(readLogLevels("booking_retry_later")).toEqual(["critical"]);
    expect(await bookings.get(connectionId, paymentId)).toMatchObject({ state: "toBook", attempts: 1 });
  });

  it("books another connection's due row when one connection's sweep fails", async () => {
    const broken = await seedConnection();
    await patchConnection(broken.connectionId, { checkedAt: now - 2 * day });
    // The health check cannot decrypt this key and throws.
    await table.getDocumentClient().send(
      new UpdateCommand({
        TableName: table.getName(),
        Key: { PK: `CONN#${broken.connectionId}`, SK: "CONN" },
        UpdateExpression: "SET holdedKey = :key",
        ExpressionAttributeValues: { ":key": "not-a-ciphertext" },
      }),
    );
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, fields);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    mockBookingPost();

    await runSweep(ctx);

    expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
    expect(readLogLevels("sweep_connection_failed")).toEqual(["error"]);
  });

  it("still books a disconnected connection's due row", async () => {
    const { connectionId, moneiAccountId } = await seedPaidInvoice();
    await bookings.markToBook(connectionId, paymentId, fields);
    await connections.disconnect(connectionId);
    mockPayment(buildPayment(moneiAccountId));
    mockInvoice();
    const posts = mockBookingPost();

    await runSweep(ctx);

    expect(posts).toHaveLength(1);
  });
});

describe("daily health check", () => {
  /** Holded's reply for the webhook as the connector created it for `connectionId`. */
  function buildOurWebhook(connectionId: string) {
    return { ...readFixture("webhook-get.json").body, url: buildOurUrl(connectionId) };
  }

  /** An active connection with a webhook, last checked `age` ago. */
  async function seedChecked(age: number) {
    const { connectionId } = await seedConnection({ holdedKey: healthKey, webhook: { id: webhookId, secret: "whsec_health" } });
    await patchConnection(connectionId, { checkedAt: now - age });
    return connectionId;
  }

  it("makes no webhook call for a connection checked less than a day ago", async () => {
    await seedChecked(day - 60_000);
    const otherCalls = recordOtherHoldedCalls();

    await runSweep(ctx);

    expect(otherCalls).toEqual([]);
  });

  it("enables a disabled webhook and keeps the time Holded disabled it", async () => {
    const connectionId = await seedChecked(day);
    // ⚠️ No real disabled webhook was captured: `disable` follows the spec example.
    holded(healthKey)
      .get(`/api/v2/webhooks/${webhookId}`)
      .reply(200, { ...buildOurWebhook(connectionId), enabled: false, disable: { at: "2026-12-09T08:00:00+00:00", reason: "Endpoint returning 5xx errors", by: null } });
    const enable = holded(healthKey).post(`/api/v2/webhooks/${webhookId}/enable`).reply(200, {});

    await runSweep(ctx);

    expect(enable.isDone()).toBe(true);
    expect((await connections.get(connectionId))?.health).toEqual({
      webhook: "disabled",
      disabledAt: Date.parse("2026-12-09T08:00:00Z"),
      holdedKey: "ok",
      checkedAt: now,
    });
  });

  it("marks the webhook missing on a 404", async () => {
    const connectionId = await seedChecked(day);
    const notFound = readFixture("webhook-not-found.json");
    holded(healthKey).get(`/api/v2/webhooks/${webhookId}`).reply(notFound.status, notFound.body);

    await runSweep(ctx);

    expect((await connections.get(connectionId))?.health).toMatchObject({ webhook: "missing", checkedAt: now });
  });

  // A Recreate stores a new webhook while the check reads the old one.
  it("keeps the health a Recreate wrote during the check", async () => {
    const connectionId = await seedChecked(day);
    const notFound = readFixture("webhook-not-found.json");
    holded(healthKey)
      .get(`/api/v2/webhooks/${webhookId}`)
      .reply(async () => {
        await connections.update(connectionId, { webhook: { id: "6b1b000000000000000000f1", secret: "whsec_recreated" } });
        return [notFound.status, notFound.body];
      });

    await runSweep(ctx);

    expect((await connections.get(connectionId))?.health.webhook).toBe("ok");
  });

  it("marks the Holded key invalid on a 401", async () => {
    const connectionId = await seedChecked(day);
    holded(healthKey).get(`/api/v2/webhooks/${webhookId}`).reply(401, readFixture("error-invalid-key.json").body);

    await runSweep(ctx);

    expect((await connections.get(connectionId))?.health).toMatchObject({ webhook: "ok", holdedKey: "invalid" });
  });

  it("sets a connection marked invalid and missing back to ok on a 200", async () => {
    const connectionId = await seedChecked(day);
    const stored = await connections.get(connectionId);
    await connections.setHealth(connectionId, stored?.holdedKey ?? "", { webhook: "missing", holdedKey: "invalid" });
    await patchConnection(connectionId, { checkedAt: now - day });
    holded(healthKey).get(`/api/v2/webhooks/${webhookId}`).reply(200, buildOurWebhook(connectionId));

    await runSweep(ctx);

    expect((await connections.get(connectionId))?.health).toEqual({ webhook: "ok", holdedKey: "ok", checkedAt: now });
  });

  // Holded allows edits of a webhook: a lost invoice.approve or another address stops new pay links.
  it.each([
    ["address", { url: "https://hooks.example.com/other" }],
    ["event list", { events: ["invoice.create", "invoice.update", "invoice.delete"] }],
  ])("sets back a webhook whose %s was changed in Holded and says so", async (_case, change) => {
    const connectionId = await seedChecked(day);
    holded(healthKey).get(`/api/v2/webhooks/${webhookId}`).reply(200, { ...buildOurWebhook(connectionId), ...change });
    const restore = holded(healthKey)
      .put(`/api/v2/webhooks/${webhookId}`, {
        url: `https://app.example.test/api/webhooks/holded/${connectionId}`,
        events: ["invoice.approve", "invoice.create", "invoice.update", "invoice.delete"],
      })
      .reply(204);

    await runSweep(ctx);

    expect(restore.isDone()).toBe(true);
    expect((await connections.get(connectionId))?.health).toEqual({ webhook: "changed", holdedKey: "ok", checkedAt: now });
  });

  it("checks a failing webhook only once a day", async () => {
    await seedChecked(day);
    const failing = holded(healthKey).get(`/api/v2/webhooks/${webhookId}`).reply(503, {});
    await runSweep(ctx);
    expect(failing.isDone()).toBe(true);
    const otherCalls = recordOtherHoldedCalls();

    await runSweep(ctx);

    expect(otherCalls).toEqual([]);
  });
});

describe("purge of disconnected connections", () => {
  async function seedDisconnected(age: number, { hasFailedBooking }: { hasFailedBooking: boolean }) {
    const { connectionId } = await seedPaidInvoice();
    if (hasFailedBooking) {
      await bookings.markToBook(connectionId, paymentId, fields);
      await bookings.markFailed(connectionId, paymentId, 422);
    }
    await connections.disconnect(connectionId);
    await patchConnection(connectionId, { disconnectedAt: now - age });
    return connectionId;
  }

  it.each([
    [29, false, "keeps"],
    [31, false, "purges"],
    [31, true, "keeps"],
    [91, true, "purges"],
  ])("disconnected %i days ago, failed booking %s: %s the connection", async (days, hasFailedBooking, outcome) => {
    const connectionId = await seedDisconnected(days * day, { hasFailedBooking });

    await runSweep(ctx);

    expect(await connections.get(connectionId)).toEqual(outcome === "keeps" ? expect.objectContaining({ connectionId }) : undefined);
  });
});
