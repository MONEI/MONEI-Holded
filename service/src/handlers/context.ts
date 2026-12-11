import { createSecrets } from "../crypto/secrets.ts";
import { createBookings } from "../db/bookings.ts";
import { type Connection, createConnections } from "../db/connections.ts";
import { createConnectStates } from "../db/connectStates.ts";
import { createInvoices } from "../db/invoices.ts";
import { createLocks } from "../db/locks.ts";
import { createPayments } from "../db/payments.ts";
import type { AppTable } from "../db/table.ts";
import { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { createHoldedClient } from "../holded/client.ts";
import { createMoneiClient } from "../monei/client.ts";
import { buildMoneiUserAgent } from "../monei/userAgent.ts";
import { createPayLinks } from "../payLink.ts";
import { createSessions } from "../session.ts";

export function createAppContext(env: Env, table: AppTable) {
  const secrets = createSecrets(env);
  const userAgent = buildMoneiUserAgent();
  const openHolded = (apiKey: string, deadline: Deadline) =>
    createHoldedClient({ apiKey, baseUrl: env.HOLDED_API_URL, userAgent, deadline });
  return {
    env,
    secrets,
    connections: createConnections(table),
    connectStates: createConnectStates(table),
    invoices: createInvoices(table),
    locks: createLocks(table),
    payments: createPayments(table),
    bookings: createBookings(table),
    sessions: createSessions(secrets),
    payLinks: createPayLinks(secrets),
    /** For a key the merchant just typed. */
    openHolded,
    /** With the connection's stored (encrypted) Holded key. */
    openHoldedFor: async ({ holdedKey }: Pick<Connection, "holdedKey">, deadline: Deadline) =>
      openHolded(await secrets.decrypt(holdedKey), deadline),
    /** With the connection's stored (encrypted) MONEI key. */
    openMoneiFor: async ({ moneiKey }: Pick<Connection, "moneiKey">, deadline: Deadline) =>
      createMoneiClient(await secrets.decrypt(moneiKey), deadline),
  };
}

export type AppContext = ReturnType<typeof createAppContext>;

// HTTP API stops a request at 30 s; a sign-in or a key check makes several Holded calls.
const REQUEST_BUDGET_MS = 25_000;

export function createRequestDeadline() {
  return new Deadline(REQUEST_BUDGET_MS);
}
