import { z } from "zod";
import type { Connection } from "../db/connections.ts";
import { alreadyConnected, createConnection } from "../connection/create.ts";
import { setUpWebhook } from "../connection/health.ts";
import { checkHoldedKey } from "../connection/holdedChecks.ts";
import type { HoldedClient } from "../holded/client.ts";
import { isHoldedNotFound } from "../holded/schemas.ts";
import { fail, failUpstream, readBody, respondJson, respondNoContent } from "../http/respond.ts";
import { log } from "../log.ts";
import { verifyMoneiKey } from "../monei/credentials.ts";
import { MoneiAuthError } from "../monei/errors.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import { apiKey } from "./session.ts";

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
      deadline,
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
    await (await ctx.openMoneiFor(connection, createRequestDeadline())).getAllowed();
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

const otherCompany = "This Holded API key belongs to another Holded company.";
const unproven =
  "Holded does not show this connection's webhook to this key, and there is no invoice to check the key with. If the key is of the same Holded account, disconnect and connect again.";

/**
 * A key of the same Holded company sees our webhook. When the webhook is gone (deleted in Holded,
 * or with a revoked key), it must read our newest invoice. A 404 does not tell a gone webhook
 * from another company, so with no invoice the key is refused while a webhook is stored; with
 * the webhook already known missing, no invoice means no links to protect, and the key may be
 * of another company (`isCompanyProven: false`).
 */
async function proveSameHoldedCompany(
  holded: HoldedClient,
  ctx: AppContext,
  connection: Connection,
): Promise<{ error: string } | { isWebhookGone: boolean; isCompanyProven: boolean }> {
  const { webhookId } = connection;
  const isWebhookExpected = webhookId !== undefined && connection.health.webhook !== "missing";
  if (isWebhookExpected) {
    try {
      await holded.getWebhook(webhookId);
      return { isWebhookGone: false, isCompanyProven: true };
    } catch (error) {
      if (!isHoldedNotFound(error)) throw error;
    }
  }
  const [newest] = await ctx.invoices.listRecent(connection.connectionId, 1);
  if (!newest) return isWebhookExpected ? { error: unproven } : { isWebhookGone: true, isCompanyProven: false };
  try {
    await holded.getInvoice(newest.invoiceId);
  } catch (error) {
    if (isHoldedNotFound(error)) return { error: otherCompany };
    throw error;
  }
  return { isWebhookGone: true, isCompanyProven: true };
}

export async function updateConnection(request: Request, ctx: AppContext, connection: Connection) {
  const input = await readBody(request, updateInput);
  if (!input) return fail(400, "Invalid connection settings.");

  const { connectionId } = connection;
  const deadline = createRequestDeadline();
  let isWebhookGone = false;
  let isCompanyProven = true;
  let holded: HoldedClient | undefined;
  try {
    if (input.moneiKey) {
      const verified = await verifyMoneiKey(input.moneiKey, deadline);
      if ("error" in verified) return fail(400, verified.error);
      if (verified.accountId !== connection.moneiAccountId || verified.mode !== connection.mode) {
        return fail(400, "This MONEI API key belongs to another MONEI account.");
      }
    }
    if (input.holdedKey) {
      holded = ctx.openHolded(input.holdedKey, deadline);
      const refusal = await checkHoldedKey(holded, ctx, { excludeConnectionId: connectionId });
      if (refusal) return fail(400, refusal.error);
      const proof = await proveSameHoldedCompany(holded, ctx, connection);
      if ("error" in proof) return fail(400, proof.error);
      ({ isWebhookGone, isCompanyProven } = proof);
    }
    // A settings page opened before a company change still lists the old company's accounts.
    if (input.treasuryId) {
      const treasuries = await (holded ?? (await ctx.openHoldedFor(connection, deadline))).listTreasuries();
      if (!treasuries.some(({ id }) => id === input.treasuryId)) {
        return fail(400, "This treasury account is not in the connected Holded company. Reload the page.");
      }
    }
  } catch (error) {
    return failUpstream("connection_update_failed", { connectionId }, error);
  }

  const holdedKey = input.holdedKey && (await ctx.secrets.encrypt(input.holdedKey));
  const outcome = await ctx.connections.update(
    connectionId,
    {
      moneiKey: input.moneiKey && (await ctx.secrets.encrypt(input.moneiKey)),
      holdedKey,
      // Another company's treasury id would go with every booking.
      treasuryId: input.treasuryId ?? (isCompanyProven ? undefined : null),
    },
    // A Recreate that stored a webhook since the proof read the connection used the old key's company.
    // A treasury account was checked with the stored key, which a key replacement may have changed.
    holdedKey
      ? { storedWebhookId: connection.webhookId ?? null }
      : input.treasuryId
        ? { storedHoldedKey: connection.holdedKey }
        : {},
  );
  if (outcome === "unchanged") {
    const current = await ctx.connections.get(connectionId);
    if (current && current.disconnectedAt === undefined) {
      return holdedKey
        ? fail(409, "The Holded webhook changed meanwhile. Try again.")
        : fail(409, "The Holded API key changed meanwhile. Reload the page.");
    }
    return fail(401, "Sign in again.");
  }
  // The UI offers "Recreate webhook" now, not after the next daily check.
  if (holdedKey && isWebhookGone) await ctx.connections.setHealth(connectionId, holdedKey, { webhook: "missing" });
  return respondNoContent();
}

/** Soft disconnect: the MONEI account is free at once; a failed webhook delete is only logged. */
export async function disconnectConnection(_request: Request, ctx: AppContext, connection: Connection) {
  const { connectionId, webhookId } = connection;
  if ((await ctx.connections.disconnect(connectionId)) === "unchanged") {
    // A transaction conflict leaves the connection active; its webhook must stay.
    const current = await ctx.connections.get(connectionId);
    if (current && current.disconnectedAt === undefined) {
      return fail(409, "The connection was not disconnected. Try again.");
    }
  }
  if (webhookId) {
    try {
      const holded = await ctx.openHoldedFor(connection, createRequestDeadline());
      await holded.deleteWebhook(webhookId);
    } catch (error) {
      log("warning", "webhook_delete_failed", { connectionId }, error);
    }
  }
  return respondNoContent({ "set-cookie": ctx.sessions.buildSignOutCookie() });
}

export async function recreateWebhook(_request: Request, ctx: AppContext, connection: Connection) {
  const holded = await ctx.openHoldedFor(connection, createRequestDeadline());
  const { error } = await setUpWebhook(connection, holded, ctx);
  return error ? fail(422, error) : respondNoContent();
}
