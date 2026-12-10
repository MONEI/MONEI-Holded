import type { AppContext } from "../handlers/context.ts";
import type { HoldedClient } from "../holded/client.ts";
import { HoldedError } from "../holded/schemas.ts";

// A well-formed id that no Holded document has: a 404 proves the scope, and nothing is written.
const MISSING_ID = "000000000000000000000000";
const anotherConnection =
  "Another MONEI connection (maybe in test mode) uses this Holded account. Sign in and disconnect it first.";

type Deps = Pick<AppContext, "env" | "connections">;

export function buildWebhookUrl(publicBaseUrl: string, connectionId: string) {
  return `${publicBaseUrl}/api/webhooks/holded/${connectionId}`;
}

function readWebhookConnectionId(url: string, publicBaseUrl: string) {
  const prefix = buildWebhookUrl(publicBaseUrl, "");
  if (!url.startsWith(prefix)) return undefined;
  const connectionId = url.slice(prefix.length);
  return /^[\w-]{1,128}$/.test(connectionId) ? connectionId : undefined;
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

/**
 * Refuses when another active connection uses this Holded account, else deletes the webhooks
 * with our URL that no active connection owns. `connectionId`'s own webhook is kept.
 */
export async function clearStaleWebhooks(
  holded: HoldedClient,
  deps: Deps,
  connectionId?: string,
): Promise<{ error: string } | { hasOwnWebhook: boolean }> {
  const ours = await listOurWebhooks(holded, deps);
  if (ours.some((webhook) => webhook.isActive && webhook.connectionId !== connectionId)) {
    return { error: anotherConnection };
  }
  for (const webhook of ours.filter(({ isActive }) => !isActive)) {
    await holded.deleteWebhook(webhook.webhookId).catch((error: unknown) => {
      if (!(error instanceof HoldedError && error.status === 404)) throw error;
    });
  }
  return { hasOwnWebhook: ours.some((webhook) => webhook.isActive) };
}

/**
 * Proves the key can read and write what the connector uses, then applies the webhook rule.
 * Returns the refusal to show; throws on a Holded failure that says nothing about the key.
 */
export async function checkHoldedKey(
  holded: HoldedClient,
  deps: Deps,
  { excludeConnectionId }: { excludeConnectionId?: string } = {},
): Promise<{ error: string } | undefined> {
  const probes = await Promise.allSettled([
    holded.listTreasuries(),
    holded.getInvoice(MISSING_ID),
    holded.getContact(MISSING_ID),
    holded.createInvoicePayment(MISSING_ID, {
      amount: 1,
      date: new Date().toISOString().slice(0, 10),
      description: "MONEI connection check",
    }),
  ]);
  for (const [index, probe] of probes.entries()) {
    const isMissingIdProbe = index > 0;
    if (probe.status === "fulfilled") {
      if (isMissingIdProbe) return { error: "Holded gave an unexpected answer to the key check." };
      continue;
    }
    if (isMissingIdProbe && probe.reason instanceof HoldedError && probe.reason.status === 404) continue;
    const refusal = readKeyRefusal(probe.reason);
    if (refusal) return { error: refusal };
    throw probe.reason;
  }

  try {
    const result = await clearStaleWebhooks(holded, deps, excludeConnectionId);
    return "error" in result ? result : undefined;
  } catch (error) {
    const refusal = readKeyRefusal(error);
    if (refusal) return { error: refusal };
    throw error;
  }
}
