import { z } from "zod";
import { createConnection } from "../connection/create.ts";
import { setUpWebhook } from "../connection/health.ts";
import { checkHoldedKey } from "../connection/holdedChecks.ts";
import type { HoldedClient } from "../holded/client.ts";
import { HoldedError } from "../holded/schemas.ts";
import { fail, failUpstream, readBody, respondJson, respondNoContent } from "../http/respond.ts";
import { log } from "../log.ts";
import { createMoneiClient } from "../monei/client.ts";
import { verifyMoneiKey } from "../monei/credentials.ts";
import { MoneiAuthError } from "../monei/errors.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import { apiKey, type Connection } from "./session.ts";

const alreadyConnected = "This MONEI account is already connected. Sign in instead.";

const connectInput = z.strictObject({ holdedKey: apiKey, moneiKey: apiKey });
const updateInput = z
  .strictObject({
    holdedKey: apiKey.optional(),
    moneiKey: apiKey.optional(),
    treasuryId: z.string().regex(/^[a-f0-9]{24}$/).optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined));

/** Manual connect: a typed MONEI key and a Holded key, checked and stored in one request. */
export async function connectManually(request: Request, ctx: AppContext) {
  const input = await readBody(request, connectInput);
  if (!input) return fail(400, "Enter a Holded and a MONEI API key.");

  const deadline = createRequestDeadline();
  try {
    // MONEI first: an already connected account is refused before any Holded quota is spent.
    const verified = await verifyMoneiKey(input.moneiKey, deadline);
    if ("error" in verified) return fail(400, verified.error);
    if (await ctx.connections.getByAccount(verified.accountId)) return fail(409, alreadyConnected);

    const holded = ctx.openHolded(input.holdedKey, deadline);
    const refusal = await checkHoldedKey(holded, ctx);
    if (refusal) return fail(400, refusal.error);

    const result = await createConnection(
      { moneiAccountId: verified.accountId, mode: verified.mode, ...input },
      holded,
      ctx,
    );
    if ("alreadyConnected" in result) return fail(409, alreadyConnected);
    return respondJson({ webhookError: result.webhookError }, 201, {
      "set-cookie": await ctx.sessions.createSessionCookie(result.connectionId),
    });
  } catch (error) {
    return failUpstream("connect_failed", {}, error);
  }
}

/** No key, secret or ciphertext leaves this view. */
export async function readConnection(_request: Request, ctx: AppContext, connection: Connection) {
  let moneiKey: "ok" | "refused" | "unknown";
  try {
    await createMoneiClient(await ctx.secrets.decrypt(connection.moneiKey), createRequestDeadline()).getAllowed();
    moneiKey = "ok";
  } catch (error) {
    if (error instanceof MoneiAuthError) {
      moneiKey = "refused";
    } else {
      log("warning", "monei_key_check_failed", { connectionId: connection.connectionId }, error);
      moneiKey = "unknown";
    }
  }

  const { health } = connection;
  return respondJson({
    connectionId: connection.connectionId,
    moneiAccountId: connection.moneiAccountId,
    mode: connection.mode,
    treasuryId: connection.treasuryId,
    health: {
      webhook: health.webhook,
      disabledAt: health.disabledAt,
      holdedKey: health.holdedKey,
      checkedAt: health.checkedAt,
    },
    moneiKey,
  });
}

/**
 * A key of the same Holded company sees our webhook; with the webhook missing, it reads our
 * newest invoice. With neither, there is no link to protect.
 */
async function isSameHoldedCompany(holded: HoldedClient, ctx: AppContext, connection: Connection) {
  try {
    if (connection.webhookId && connection.health.webhook !== "missing") {
      await holded.getWebhook(connection.webhookId);
      return true;
    }
    const [newest] = await ctx.invoices.listRecent(connection.connectionId, 1);
    if (newest) await holded.getInvoice(newest.invoiceId);
    return true;
  } catch (error) {
    if (error instanceof HoldedError && error.status === 404) return false;
    throw error;
  }
}

export async function updateConnection(request: Request, ctx: AppContext, connection: Connection) {
  const input = await readBody(request, updateInput);
  if (!input) return fail(400, "Invalid connection settings.");

  const { connectionId } = connection;
  const deadline = createRequestDeadline();
  try {
    if (input.moneiKey) {
      const verified = await verifyMoneiKey(input.moneiKey, deadline);
      if ("error" in verified) return fail(400, verified.error);
      if (verified.accountId !== connection.moneiAccountId || verified.mode !== connection.mode) {
        return fail(400, "This MONEI API key belongs to another MONEI account.");
      }
    }
    if (input.holdedKey) {
      const holded = ctx.openHolded(input.holdedKey, deadline);
      const refusal = await checkHoldedKey(holded, ctx, { excludeConnectionId: connectionId });
      if (refusal) return fail(400, refusal.error);
      if (!(await isSameHoldedCompany(holded, ctx, connection))) {
        return fail(400, "This Holded API key belongs to another Holded company.");
      }
    }
  } catch (error) {
    return failUpstream("connection_update_failed", { connectionId }, error);
  }

  const outcome = await ctx.connections.update(connectionId, {
    moneiKey: input.moneiKey && (await ctx.secrets.encrypt(input.moneiKey)),
    holdedKey: input.holdedKey && (await ctx.secrets.encrypt(input.holdedKey)),
    treasuryId: input.treasuryId,
  });
  return outcome === "written" ? respondNoContent() : fail(401, "Sign in again.");
}

/** Soft disconnect: the MONEI account is free at once; a failed webhook delete is only logged. */
export async function disconnectConnection(_request: Request, ctx: AppContext, connection: Connection) {
  const { connectionId, webhookId } = connection;
  await ctx.connections.disconnect(connectionId);
  if (webhookId) {
    try {
      const holded = ctx.openHolded(await ctx.secrets.decrypt(connection.holdedKey), createRequestDeadline());
      await holded.deleteWebhook(webhookId);
    } catch (error) {
      log("warning", "webhook_delete_failed", { connectionId }, error);
    }
  }
  return respondNoContent({ "set-cookie": ctx.sessions.buildSignOutCookie() });
}

export async function recreateWebhook(_request: Request, ctx: AppContext, connection: Connection) {
  const holded = ctx.openHolded(await ctx.secrets.decrypt(connection.holdedKey), createRequestDeadline());
  const { error } = await setUpWebhook(connection.connectionId, holded, ctx);
  return error ? fail(422, error) : respondNoContent();
}
