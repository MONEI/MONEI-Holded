import type { Health } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import type { Connection } from "../db/connections.ts";
import { type HoldedClient, WEBHOOK_EVENTS } from "../holded/client.ts";
import { HoldedError, holdedUnavailableMessage, isHoldedNotFound, isHoldedTransient } from "../holded/schemas.ts";
import { log } from "../log.ts";
import { buildWebhookUrl, clearStaleWebhooks, readKeyRefusal } from "./holdedChecks.ts";

type Deps = Pick<AppContext, "env" | "connections" | "secrets" | "locks">;

function describeWebhookFailure(error: unknown) {
  if (error instanceof HoldedError) {
    if (error.status === 409 && error.event) {
      return `Another Holded integration already receives "${error.event}".`;
    }
    if (error.status === 422) return "Holded refused the webhook address.";
    if (isHoldedTransient(error)) return holdedUnavailableMessage;
  }
  return readKeyRefusal(error) ?? "Could not create the Holded webhook.";
}

/**
 * The daily check of a connection's webhook and Holded key. Every write is conditional on the
 * key ciphertext and the webhook id this check used, so a late answer for a replaced key or
 * webhook changes nothing. Every
 * outcome stamps `checkedAt`, so a failing check costs one Holded call a day, not one per sweep.
 * Holded allows edits of a webhook's address and events, so a changed webhook is set back (an
 * update, not a delete: after a change of the public base URL, each webhook moves to the new one).
 */
export async function checkWebhookHealth(
  connection: Connection,
  holded: HoldedClient,
  { connections, env }: Pick<AppContext, "connections" | "env">,
) {
  const { connectionId, holdedKey, webhookId } = connection;
  if (!webhookId) return;
  const checkedAt = Date.now();
  // A Recreate during the check stores a new webhook id; the old webhook's answer is not its health.
  const setHealth = (health: Partial<Health>) =>
    connections.setHealth(connectionId, holdedKey, { ...health, checkedAt }, { storedWebhookId: webhookId });

  let webhook;
  try {
    webhook = await holded.getWebhook(webhookId);
  } catch (error) {
    if (isHoldedNotFound(error)) return setHealth({ webhook: "missing", holdedKey: "ok" });
    // ⚠️ A revoked real key was never tried (Task 9); a made-up key gets 401.
    if (error instanceof HoldedError && error.kind === "unauthorized") return setHealth({ holdedKey: "invalid" });
    log("warning", "webhook_health_check_failed", { connectionId }, error);
    return setHealth({});
  }

  const url = buildWebhookUrl(env.PUBLIC_BASE_URL, connectionId);
  const isChanged = webhook.url !== url || WEBHOOK_EVENTS.some((event) => !webhook.events.includes(event));
  if (isChanged) {
    try {
      await holded.restoreWebhook(webhookId, url);
    } catch (error) {
      log("warning", "webhook_restore_failed", { connectionId }, error);
    }
  }
  // Stays `changed` after the restore, as `disabled` does after the enable.
  if (webhook.enabled) return setHealth({ webhook: isChanged ? "changed" : "ok", holdedKey: "ok" });

  // Stays `disabled` (with Holded's time) after the enable: invoices approved meanwhile have no
  // link, and the UI says so until the next daily check finds the webhook enabled.
  try {
    await holded.enableWebhook(webhookId);
  } catch (error) {
    log("warning", "webhook_enable_failed", { connectionId }, error);
  }
  return setHealth({ webhook: "disabled", disabledAt: webhook.disabledAt ?? checkedAt, holdedKey: "ok" });
}

/**
 * The webhook step of connection creation and of "Recreate webhook": clears stale webhooks with
 * our URL, then subscribes the connection. Never throws, so a connection that was just created
 * keeps its MONEI key; the reason is shown with "Recreate webhook". Holds the connection's
 * webhook lock until the new id is stored, so no stale-webhook clear deletes it meanwhile.
 * `holded` must use the key whose stored ciphertext is `holdedKey`: a key replaced meanwhile may
 * belong to another Holded account, so the webhook is stored only while that key is unchanged.
 */
export async function setUpWebhook(
  { connectionId, holdedKey }: Pick<Connection, "connectionId" | "holdedKey">,
  holded: HoldedClient,
  deps: Deps,
): Promise<{ error?: string }> {
  try {
    const outcome = await deps.locks.runWithWebhookLock(connectionId, async (): Promise<{ error?: string }> => {
      const cleared = await clearStaleWebhooks(holded, deps, { connectionId, isOwnLockHeld: true });
      if ("error" in cleared) return cleared;
      if (cleared.hasOwnWebhook) return {};

      const webhook = await holded.createWebhook(buildWebhookUrl(deps.env.PUBLIC_BASE_URL, connectionId));
      const written = await deps.connections.update(
        connectionId,
        { webhook: { id: webhook.id, secret: await deps.secrets.encrypt(webhook.secret) } },
        { storedHoldedKey: holdedKey },
      );
      if (written === "unchanged") {
        await holded.deleteWebhook(webhook.id).catch(() => undefined);
        return { error: "The connection was disconnected or its Holded key was replaced. Try again." };
      }
      return {};
    });
    if (outcome === "held") {
      log("warning", "webhook_setup_skipped", { connectionId });
      return { error: "The Holded webhook is being set up. Try again in a minute." };
    }
    return outcome.value;
  } catch (error) {
    log("warning", "webhook_setup_failed", { connectionId }, error);
    return { error: describeWebhookFailure(error) };
  }
}
