import { createHash } from "node:crypto";
import { Connect, ConnectException, type ConnectResult } from "@monei-js/node-sdk";
import { z } from "zod";
import { alreadyConnected, createConnection } from "../connection/create.ts";
import { type Mode, modes } from "../db/connections.ts";
import { CONNECT_STATE_LIFETIME_SECONDS, type ConnectAttempt } from "../db/connectStates.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import type { AppContext } from "../handlers/context.ts";
import { describeBrokerRefusal, possibleKeyHint, revokeOldKeyHint, revokeUnusedKeyHint } from "./messages.ts";
import type { ConnectPageState } from "./page.ts";

// HTTP API stops a request at 30 s. The broker needs 9-15 s for a cold key create, and the
// connection must still be saved after the exchange.
const EXCHANGE_LIMIT_MS = 20_000;

export const connectState = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export function getNonceCookieName(state: string) {
  return `__Host-holded-connect-${state}`;
}

// Browsers drop a `__Host-` cookie only when the clearing cookie repeats its attributes.
function formatNonceCookie(state: string, value: string, maxAgeSeconds: number) {
  return `${getNonceCookieName(state)}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function buildNonceCookie(state: string, nonce: string) {
  return formatNonceCookie(state, nonce, CONNECT_STATE_LIFETIME_SECONDS);
}

export function buildNonceClearCookie(state: string) {
  return formatNonceCookie(state, "", 0);
}

export function hashConnectValue(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

export function buildRedirectUri(env: Env) {
  return new URL(`${env.PUBLIC_BASE_URL}/api/connect/callback`).href;
}

export type ConnectOutcome = {
  state: ConnectPageState;
  status: number;
  messages: string[];
  /** Set when the merchant is signed in to this connection. */
  connectionId?: string;
};

class ExchangeTimeout extends Error {}

/** `Connect.exchange` takes no abort signal; a late answer is dropped. */
async function exchangeWithin(limitMs: number, exchange: Promise<ConnectResult>) {
  exchange.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ExchangeTimeout()), limitMs);
  });
  try {
    return await Promise.race([exchange, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Redeems the code and uses only the offer of the attempt's mode: a new connection, or a new
 * MONEI key for the Reconnect's connection. Every outcome that leaves a minted key unused says
 * to revoke it.
 */
export async function completeConnect(
  ctx: AppContext,
  { attempt, code, deadline }: { attempt: ConnectAttempt; code: string; deadline: Deadline },
): Promise<ConnectOutcome> {
  const { mode } = attempt;
  const offer = await exchangeWithin(
    EXCHANGE_LIMIT_MS,
    Connect.exchange(code, attempt.verifier, "holded", buildRedirectUri(ctx.env), ctx.env.MONEI_CONNECT_URL),
  );
  const finish = (outcome: ConnectOutcome, { isKeyKept }: { isKeyKept: boolean }) => {
    const hasUnusedKey = modes.some((offered: Mode) => offer[offered] && !(isKeyKept && offered === mode));
    return hasUnusedKey ? { ...outcome, messages: [...outcome.messages, revokeUnusedKeyHint] } : outcome;
  };

  const offered = offer[mode];
  if (!offered) {
    return finish(
      { state: "failed", status: 502, messages: [describeBrokerRefusal(mode, offer.errors?.[mode])] },
      { isKeyKept: false },
    );
  }

  if (attempt.connectionId) {
    const refuse = (message: string) =>
      finish({ state: "refused", status: 409, messages: [message] }, { isKeyKept: false });
    const { connectionId } = attempt;
    const connection = await ctx.connections.get(connectionId);
    if (connection && connection.moneiAccountId !== offered.accountId) {
      return refuse("You approved another MONEI account. Reconnect with the account this connection uses.");
    }
    // The update writes only to an active connection.
    const written = connection
      ? await ctx.connections.update(connectionId, { moneiKey: await ctx.secrets.encrypt(offered.apiKey) })
      : "unchanged";
    if (written === "unchanged") {
      return refuse("This connection was disconnected. Start a new connection instead.");
    }
    return finish(
      {
        state: "connected",
        status: 200,
        messages: ["The MONEI API key was replaced.", revokeOldKeyHint],
        connectionId,
      },
      { isKeyKept: true },
    );
  }

  if (!attempt.holdedKey) throw new Error("Connect state has neither a Holded key nor a connection");
  const holdedKey = await ctx.secrets.decrypt(attempt.holdedKey);
  const result = await createConnection(
    { moneiAccountId: offered.accountId, mode, moneiKey: offered.apiKey, holdedKey },
    ctx.openHolded(holdedKey, deadline),
    ctx,
    deadline,
  );
  if ("alreadyConnected" in result) {
    return finish({ state: "refused", status: 409, messages: [alreadyConnected] }, { isKeyKept: false });
  }
  const { connectionId, webhookError } = result;
  const messages = [`Connected in ${mode} mode.`];
  if (webhookError) {
    messages.push(
      `The Holded webhook was not created: ${webhookError} Press "Recreate webhook" on the connection page.`,
    );
  }
  return finish({ state: "connected", status: 200, messages, connectionId }, { isKeyKept: true });
}

/** The page for an exchange or storage failure; only a storage failure is unexpected. */
export function readConnectFailure(error: unknown): ConnectOutcome & { isUnexpected: boolean } {
  if (error instanceof ConnectException) {
    const message =
      error.code === "invalid_grant"
        ? "The MONEI authorization code expired or was already used. Start Connect again."
        : "MONEI could not complete the authorization. Start Connect again.";
    // A slow key create, a lost answer and an unreadable one all get this code; any other code comes before a key.
    const messages = error.code === "temporarily_unavailable" ? [message, possibleKeyHint] : [message];
    return { state: "failed", status: 502, messages, isUnexpected: false };
  }
  if (error instanceof ExchangeTimeout) {
    // The broker may still create the key after we stop waiting.
    return {
      state: "failed",
      status: 504,
      messages: ["MONEI did not answer in time. Start Connect again.", possibleKeyHint],
      isUnexpected: false,
    };
  }
  return {
    state: "failed",
    status: 500,
    // Only a failure after the exchange gets here, so a key may exist.
    messages: ["Could not save the MONEI connection. Start Connect again.", revokeUnusedKeyHint],
    isUnexpected: true,
  };
}
