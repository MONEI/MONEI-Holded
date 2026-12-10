import type { AppContext } from "../handlers/context.ts";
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
