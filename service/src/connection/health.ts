import type { Health } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import type { Connection } from "../handlers/session.ts";
import type { HoldedClient } from "../holded/client.ts";
import { HoldedError } from "../holded/schemas.ts";
import { log } from "../log.ts";
import { buildWebhookUrl, clearStaleWebhooks, readKeyRefusal } from "./holdedChecks.ts";

type Deps = Pick<AppContext, "env" | "connections" | "secrets">;

function describeWebhookFailure(error: unknown) {
  if (error instanceof HoldedError) {
    if (error.status === 409 && error.event) {
      return `Another Holded integration already receives "${error.event}".`;
    }
    if (error.status === 422) return "Holded refused the webhook address.";
    if (error.kind === "retryable" || error.kind === "monthLimit") {
      return "Holded is not available right now. Try again later.";
    }
  }
  return readKeyRefusal(error) ?? "Could not create the Holded webhook.";
}

/**
 * The daily check of a connection's webhook and Holded key. Every write is conditional on the
 * key ciphertext this check used, so a late answer for a replaced key changes nothing. Every
 * outcome stamps `checkedAt`, so a failing check costs one Holded call a day, not one per sweep.
 */
export async function checkWebhookHealth(
  connection: Connection,
  holded: HoldedClient,
  { connections }: Pick<AppContext, "connections">,
) {
  const { connectionId, holdedKey, webhookId } = connection;
  if (!webhookId) return;
  const checkedAt = Date.now();
  const setHealth = (health: Partial<Health>) => connections.setHealth(connectionId, holdedKey, { ...health, checkedAt });

  let webhook;
  try {
    webhook = await holded.getWebhook(webhookId);
  } catch (error) {
    if (error instanceof HoldedError && error.status === 404) return setHealth({ webhook: "missing", holdedKey: "ok" });
    // ⚠️ A revoked real key was never tried (Task 9); a made-up key gets 401.
    if (error instanceof HoldedError && error.kind === "unauthorized") return setHealth({ holdedKey: "invalid" });
    log("warning", "webhook_health_check_failed", { connectionId }, error);
    return setHealth({});
  }
  if (webhook.enabled) return setHealth({ webhook: "ok", holdedKey: "ok" });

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
 * keeps its MONEI key; the reason is shown with "Recreate webhook".
 */
export async function setUpWebhook(
  connectionId: string,
  holded: HoldedClient,
  deps: Deps,
): Promise<{ error?: string }> {
  try {
    const cleared = await clearStaleWebhooks(holded, deps, connectionId);
    if ("error" in cleared) return cleared;
    if (cleared.hasOwnWebhook) return {};

    const webhook = await holded.createWebhook(buildWebhookUrl(deps.env.PUBLIC_BASE_URL, connectionId));
    const outcome = await deps.connections.update(connectionId, {
      webhook: { id: webhook.id, secret: await deps.secrets.encrypt(webhook.secret) },
    });
    if (outcome === "unchanged") {
      await holded.deleteWebhook(webhook.id).catch(() => undefined);
      return { error: "The connection was disconnected." };
    }
    return {};
  } catch (error) {
    log("warning", "webhook_setup_failed", { connectionId }, error);
    return { error: describeWebhookFailure(error) };
  }
}
