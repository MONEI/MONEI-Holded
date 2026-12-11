import { z } from "zod";
import type { Connection } from "../db/connections.ts";
import { checkWebhookWrite, listOurWebhooks, readKeyRefusal } from "../connection/holdedChecks.ts";
import { fail, failUpstream, readBody, respondNoContent } from "../http/respond.ts";
import { verifyMoneiKey } from "../monei/credentials.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

type SessionHandler = (
  request: Request,
  ctx: AppContext,
  connection: Connection,
  param: string,
) => Promise<Response>;

export const apiKey = z.string().trim().min(1).max(512);
const signInInput = z.union([z.strictObject({ holdedKey: apiKey }), z.strictObject({ moneiKey: apiKey })]);

/** Runs `handler` for the session's connection; a missing session or a disconnected connection gets 401. */
export function requireSession(handler: SessionHandler) {
  return async (request: Request, ctx: AppContext, param: string) => {
    const connectionId = await ctx.sessions.readSessionCookie(request.headers.get("cookie"));
    const connection = connectionId ? await ctx.connections.get(connectionId) : undefined;
    if (!connection || connection.disconnectedAt !== undefined) return fail(401, "Sign in again.");
    return handler(request, ctx, connection, param);
  };
}

/**
 * Only signs in: a Holded key finds the connection through our webhook and must also write webhooks,
 * a MONEI key finds it through its account.
 */
export async function signIn(request: Request, ctx: AppContext) {
  const input = await readBody(request, signInInput);
  if (!input) return fail(400, "Enter a Holded or a MONEI API key.");

  const deadline = createRequestDeadline();
  let connectionId: string | undefined;
  try {
    if ("holdedKey" in input) {
      const holded = ctx.openHolded(input.holdedKey, deadline);
      let ours;
      try {
        ours = await listOurWebhooks(holded, ctx);
      } catch (error) {
        const refusal = readKeyRefusal(error);
        if (!refusal) throw error;
        return fail(401, refusal);
      }
      connectionId = ours.find(({ isActive }) => isActive)?.connectionId;
      // Probed only after a match, so a key of no connection costs one call.
      const refusal = connectionId && (await checkWebhookWrite(holded));
      if (refusal) return fail(401, refusal.error);
    } else {
      const verified = await verifyMoneiKey(input.moneiKey, deadline);
      if ("error" in verified) return fail(401, verified.error);
      const connection = await ctx.connections.getByAccount(verified.accountId);
      if (connection && connection.disconnectedAt === undefined) connectionId = connection.connectionId;
    }
  } catch (error) {
    return failUpstream("sign_in_failed", {}, error);
  }

  if (!connectionId) return fail(401, "No connection uses this API key.");
  return respondNoContent({ "set-cookie": await ctx.sessions.createSessionCookie(connectionId) });
}

export async function signOut(_request: Request, ctx: AppContext) {
  return respondNoContent({ "set-cookie": ctx.sessions.buildSignOutCookie() });
}
