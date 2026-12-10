import type { Mode } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import type { HoldedClient } from "../holded/client.ts";
import { setUpWebhook } from "./health.ts";

/**
 * One connection per MONEI account. A webhook failure keeps the connection (and its MONEI key)
 * with `health.webhook: missing` and returns the reason.
 */
export async function createConnection(
  fields: { moneiAccountId: string; mode: Mode; moneiKey: string; holdedKey: string },
  holded: HoldedClient,
  deps: Pick<AppContext, "env" | "connections" | "secrets">,
): Promise<{ alreadyConnected: true } | { connectionId: string; webhookError?: string }> {
  const connectionId = await deps.connections.create({
    moneiAccountId: fields.moneiAccountId,
    mode: fields.mode,
    moneiKey: await deps.secrets.encrypt(fields.moneiKey),
    holdedKey: await deps.secrets.encrypt(fields.holdedKey),
  });
  if (!connectionId) return { alreadyConnected: true };

  const { error } = await setUpWebhook(connectionId, holded, deps);
  return { connectionId, webhookError: error };
}
