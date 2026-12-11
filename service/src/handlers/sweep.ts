import { bookPayment } from "../booking/book.ts";
import { checkWebhookHealth } from "../connection/health.ts";
import { log } from "../log.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import { type Connection, MAX_RETENTION_MS, RETENTION_MS } from "../db/connections.ts";

// 80 bookings per hour per connection, far above expected volume, inside the Lambda deadline.
const DUE_ROWS_PER_CONNECTION = 20;
const HEALTH_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const PURGE_BATCH = 500;

/**
 * Every 15 minutes: each connection's due bookings (at most 20, so one backlog never delays
 * another connection), the daily health check of active connections, then purges. Connections
 * run in parallel and one connection's failure never stops the others.
 */
export async function runSweep(ctx: AppContext) {
  const now = Date.now();
  const results = await Promise.allSettled(
    (await ctx.connections.list()).map((connection) => sweepConnection(ctx, connection, now)),
  );
  for (const result of results) {
    if (result.status === "rejected") log("error", "sweep_connection_failed", {}, result.reason);
  }
}

async function sweepConnection(ctx: AppContext, connection: Connection, now: number) {
  const { connectionId } = connection;
  try {
    await bookDueRows(ctx, connection, now);
  } catch (error) {
    log("error", "sweep_bookings_failed", { connectionId }, error);
  }

  if (connection.disconnectedAt === undefined) {
    if (connection.health.checkedAt > now - HEALTH_CHECK_INTERVAL_MS) return;
    const holded = await ctx.openHoldedFor(connection, createRequestDeadline());
    await checkWebhookHealth(connection, holded, ctx);
    return;
  }

  const age = now - connection.disconnectedAt;
  if (age < RETENTION_MS) return;
  if (age < MAX_RETENTION_MS) {
    const unbooked = await ctx.bookings.listUnbooked(connectionId);
    if (unbooked.length > 0) return;
  }
  const outcome = await ctx.connections.purgeBatch(connectionId, PURGE_BATCH);
  log("info", "connection_purged", { connectionId, outcome });
}

async function bookDueRows(ctx: AppContext, connection: Connection, now: number) {
  const { connectionId } = connection;
  for (const { paymentId, invoiceId } of await ctx.bookings.listDue(connectionId, now, DUE_ROWS_PER_CONNECTION)) {
    try {
      // A held lock: a callback or a pay request is booking this invoice now.
      await ctx.locks.runWithLock(connectionId, invoiceId, () =>
        // One request deadline per row: it stays inside the lock lease (LOCK_LEASE_SECONDS in db/locks.ts).
        bookPayment(ctx, { connection, paymentId, deadline: createRequestDeadline() }),
      );
    } catch (error) {
      log("critical", "sweep_booking_failed", { connectionId, paymentId, invoiceId }, error);
    }
  }
}
