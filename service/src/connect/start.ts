import { randomBytes } from "node:crypto";
import { Connect } from "@monei-js/node-sdk";
import { z } from "zod";
import { checkHoldedKey } from "../connection/holdedChecks.ts";
import { type Mode, modes } from "../db/connections.ts";
import { CONNECT_STATE_LIFETIME_SECONDS } from "../db/connectStates.ts";
import { type AppContext, createRequestDeadline } from "../handlers/context.ts";
import { apiKey, requireSession } from "../handlers/session.ts";
import { fail, failUpstream, readBody, respondJson } from "../http/respond.ts";
import { buildRedirectUri, getNonceCookieName, hashConnectValue } from "./service.ts";

// A Reconnect sends no fields: it uses the session's connection and that connection's mode.
const startInput = z.union([z.strictObject({ holdedKey: apiKey, mode: z.enum(modes) }), z.strictObject({})]);

/**
 * Stores the Connect state and gives this browser its nonce cookie, one cookie per state, so a
 * second start in another tab leaves the first working. Returns the broker URL to navigate to.
 */
async function beginConnect(
  ctx: AppContext,
  fields: { mode: Mode; holdedKey: string } | { mode: Mode; connectionId: string },
) {
  const { url, state, verifier } = Connect.start("holded", buildRedirectUri(ctx.env), ctx.env.MONEI_CONNECT_URL);
  const nonce = randomBytes(32).toString("base64url");
  await ctx.connectStates.create(state, { ...fields, verifier, nonceHash: hashConnectValue(nonce) });
  return respondJson({ url }, 200, {
    "set-cookie": `${getNonceCookieName(state)}=${nonce}; Path=/; Max-Age=${CONNECT_STATE_LIFETIME_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
  });
}

const startReconnect = requireSession(async (_request, ctx, connection) =>
  beginConnect(ctx, { connectionId: connection.connectionId, mode: connection.mode }),
);

export async function startConnect(request: Request, ctx: AppContext, param: string) {
  const input = await readBody(request, startInput);
  if (!input) return fail(400, "Enter a Holded API key and choose Live or Test.");
  if (!("holdedKey" in input)) return startReconnect(request, ctx, param);

  try {
    const refusal = await checkHoldedKey(ctx.openHolded(input.holdedKey, createRequestDeadline()), ctx);
    if (refusal) return fail(400, refusal.error);
  } catch (error) {
    return failUpstream("connect_start_failed", {}, error);
  }
  return beginConnect(ctx, { holdedKey: await ctx.secrets.encrypt(input.holdedKey), mode: input.mode });
}
