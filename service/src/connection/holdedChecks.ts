import { connectionIdSchema } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import type { HoldedClient } from "../holded/client.ts";
import { HoldedError, isHoldedNotFound, isHoldedTransient } from "../holded/schemas.ts";
import { log } from "../log.ts";

// A well-formed id that no Holded document has: a 404 proves the scope, and nothing is written.
const MISSING_ID = "000000000000000000000000";
const anotherConnection =
  "Another MONEI connection (maybe in test mode) uses this Holded account. Sign in and disconnect it first.";
const setupInProgress = "A Holded webhook is being set up for this Holded account. Try again in a minute.";

type Deps = Pick<AppContext, "env" | "connections">;

export function buildWebhookUrl(publicBaseUrl: string, connectionId: string) {
  return `${publicBaseUrl}/api/webhooks/holded/${connectionId}`;
}

function readWebhookConnectionId(url: string, publicBaseUrl: string) {
  const prefix = buildWebhookUrl(publicBaseUrl, "");
  if (!url.startsWith(prefix)) return undefined;
  const connectionId = url.slice(prefix.length);
  return connectionIdSchema.safeParse(connectionId).success ? connectionId : undefined;
}

/** The refusal to show for a Holded key that cannot do what the connector needs, if any. */
export function readKeyRefusal(error: unknown) {
  if (!(error instanceof HoldedError)) return undefined;
  if (error.kind === "unauthorized") return "Holded refused the API key.";
  if (error.status === 403) {
    return error.scope
      ? `The Holded API key needs the ${error.scope} permission.`
      : "The Holded API key lacks a required permission.";
  }
  return undefined;
}

/**
 * Refuses a key that may not write webhooks: a session disconnects and recreates the webhook with
 * the stored key, so a key that only reads webhooks must not get one. Spec only (never run): the
 * scope is assumed to be checked before the id, as for the invoice payment probe. Only a refusal
 * refuses, so an unproven answer to a missing id never locks every merchant out.
 */
export async function checkWebhookWrite(holded: HoldedClient): Promise<{ error: string } | undefined> {
  try {
    await holded.enableWebhook(MISSING_ID);
  } catch (error) {
    const refusal = readKeyRefusal(error);
    if (refusal) return { error: refusal };
    if (isHoldedTransient(error) || !(error instanceof HoldedError)) throw error;
  }
  return undefined;
}

/**
 * The Holded account's webhooks that point at a connection of this service. `isActive` is true
 * only when the connection is active and stored this webhook's id: the connection id is in every
 * pay link, so anyone can point a webhook of their own Holded account at it.
 */
export async function listOurWebhooks(holded: HoldedClient, { env, connections }: Deps) {
  const ours = [];
  for (const webhook of await holded.listWebhooks()) {
    const connectionId = readWebhookConnectionId(webhook.url, env.PUBLIC_BASE_URL);
    if (!connectionId) continue;
    const connection = await connections.get(connectionId);
    const isActive =
      connection !== undefined &&
      connection.disconnectedAt === undefined &&
      connection.webhookId === webhook.id;
    ours.push({ webhookId: webhook.id, connectionId, isActive });
  }
  return ours;
}

async function deleteWebhookIfPresent(holded: HoldedClient, webhookId: string) {
  await holded.deleteWebhook(webhookId).catch((error: unknown) => {
    if (!isHoldedNotFound(error)) throw error;
  });
}

/**
 * Refuses when another active connection uses this Holded account, else deletes the webhooks
 * with our URL that no active connection owns. `connectionId`'s own webhook is kept.
 *
 * Holded creates a webhook before setup stores its id, so a webhook that looks stale may be one a
 * setup is storing now: each delete runs under its connection's webhook lock, after a fresh read
 * of that connection. `isOwnLockHeld` says the caller is that setup for `connectionId`.
 */
export async function clearStaleWebhooks(
  holded: HoldedClient,
  deps: Deps & Pick<AppContext, "locks">,
  { connectionId, isOwnLockHeld }: { connectionId?: string; isOwnLockHeld?: boolean } = {},
): Promise<{ error: string } | { hasOwnWebhook: boolean }> {
  const ours = await listOurWebhooks(holded, deps);
  if (ours.some((webhook) => webhook.isActive && webhook.connectionId !== connectionId)) {
    return { error: anotherConnection };
  }
  let hasOwnWebhook = ours.some((webhook) => webhook.isActive);
  for (const webhook of ours.filter(({ isActive }) => !isActive)) {
    if (isOwnLockHeld && webhook.connectionId === connectionId) {
      await deleteWebhookIfPresent(holded, webhook.webhookId);
      continue;
    }
    const outcome = await deps.locks.runWithWebhookLock(webhook.connectionId, async () => {
      const current = await deps.connections.get(webhook.connectionId);
      if (current && current.disconnectedAt === undefined && current.webhookId === webhook.webhookId) {
        return "stored" as const;
      }
      await deleteWebhookIfPresent(holded, webhook.webhookId);
      return "deleted" as const;
    });
    if (outcome === "held") {
      log("warning", "webhook_clear_skipped", { connectionId: webhook.connectionId });
      return { error: setupInProgress };
    }
    if (outcome.value === "stored") {
      if (webhook.connectionId !== connectionId) return { error: anotherConnection };
      hasOwnWebhook = true;
    }
  }
  return { hasOwnWebhook };
}

/**
 * Proves the key can read and write what the connector uses, then applies the webhook rule.
 * Returns the refusal to show; throws on a Holded failure that says nothing about the key.
 */
export async function checkHoldedKey(
  holded: HoldedClient,
  deps: Deps & Pick<AppContext, "locks">,
  { excludeConnectionId }: { excludeConnectionId?: string } = {},
): Promise<{ error: string } | undefined> {
  // One parallel round: the treasury list must load, and each missing-id probe must answer 404.
  const [[treasuryProbe], [webhookWriteProbe], missingIdProbes] = await Promise.all([
    Promise.allSettled([holded.listTreasuries()]),
    Promise.allSettled([checkWebhookWrite(holded)]),
    Promise.allSettled([
      holded.getInvoice(MISSING_ID),
      holded.getContact(MISSING_ID),
      holded.createInvoicePayment(MISSING_ID, {
        amount: 1,
        date: new Date().toISOString().slice(0, 10),
        description: "MONEI connection check",
      }),
    ]),
  ]);
  if (treasuryProbe.status === "rejected") return refuseOrThrow(treasuryProbe.reason);
  for (const probe of missingIdProbes) {
    if (probe.status === "fulfilled") return { error: "Holded gave an unexpected answer to the key check." };
    if (!isHoldedNotFound(probe.reason)) return refuseOrThrow(probe.reason);
  }
  if (webhookWriteProbe.status === "rejected") throw webhookWriteProbe.reason;
  if (webhookWriteProbe.value) return webhookWriteProbe.value;

  try {
    const result = await clearStaleWebhooks(holded, deps, { connectionId: excludeConnectionId });
    return "error" in result ? result : undefined;
  } catch (error) {
    return refuseOrThrow(error);
  }
}

function refuseOrThrow(error: unknown) {
  const refusal = readKeyRefusal(error);
  if (refusal) return { error: refusal };
  throw error;
}
