import type { Mode } from "../db/connections.ts";
import type { Deadline } from "../deadline.ts";
import type { AppContext } from "../handlers/context.ts";
import type { HoldedClient } from "../holded/client.ts";
import { setUpWebhook } from "./health.ts";

// Below this, a webhook that Holded creates after our call aborts is never stored; the merchant
// presses "Recreate webhook" instead.
const WEBHOOK_STEP_MIN_MS = 6_000;

export const alreadyConnected = "This MONEI account is already connected. Sign in instead.";

/**
 * One connection per MONEI account. A webhook failure, or too little time left for the webhook
 * step, keeps the connection (and its MONEI key) with `health.webhook: missing` and returns the
 * reason.
 */
export async function createConnection(
  fields: { moneiAccountId: string; mode: Mode; moneiKey: string; holdedKey: string },
  holded: HoldedClient,
  deps: Pick<AppContext, "env" | "connections" | "secrets" | "locks">,
  deadline: Deadline,
): Promise<{ alreadyConnected: true } | { connectionId: string; webhookError?: string }> {
  const holdedKey = await deps.secrets.encrypt(fields.holdedKey);
  const connectionId = await deps.connections.create({
    moneiAccountId: fields.moneiAccountId,
    mode: fields.mode,
    moneiKey: await deps.secrets.encrypt(fields.moneiKey),
    holdedKey,
  });
  if (!connectionId) return { alreadyConnected: true };

  if (deadline.remainingMs < WEBHOOK_STEP_MIN_MS) {
    return { connectionId, webhookError: "There was no time left to create the Holded webhook." };
  }
  const { error } = await setUpWebhook({ connectionId, holdedKey }, holded, deps);
  return { connectionId, webhookError: error };
}
