import { receiveConnectCallback } from "../connect/callback.ts";
import { startConnect } from "../connect/start.ts";
import {
  connectManually,
  disconnectConnection,
  readConnection,
  recreateWebhook,
  updateConnection,
} from "../handlers/connection.ts";
import { retryBooking } from "../handlers/bookings.ts";
import type { AppContext } from "../handlers/context.ts";
import { receiveHoldedWebhook } from "../handlers/holdedWebhook.ts";
import { listInvoices } from "../handlers/invoices.ts";
import { receiveMoneiCallback } from "../handlers/moneiCallback.ts";
import { payInvoice, showPayPage } from "../handlers/pay.ts";
import { requireSession, signIn, signOut } from "../handlers/session.ts";
import { readTreasuries } from "../handlers/treasuries.ts";
import { readBasePath } from "../env.ts";
import { fail } from "../http/respond.ts";
import { isSameOrigin } from "../http/writeGuard.ts";

export type Router = (request: Request) => Promise<Response>;
/** `param` is the path segment a `:name` pattern segment matched; empty for a fixed path. */
type Handler = (request: Request, ctx: AppContext, param: string) => Promise<Response>;
type Route = { handle: Handler; isGuarded: boolean };

const requireSameOrigin = (handle: Handler): Route => ({ handle, isGuarded: true });
const allowAnyOrigin = (handle: Handler): Route => ({ handle, isGuarded: false });

// A `:name` segment matches one non-empty path segment; a pattern has at most one.
const routes: [pattern: string, methods: Partial<Record<string, Route>>][] = [
  ["/api/connect/start", { POST: requireSameOrigin(startConnect) }],
  // The broker's redirect: authenticated by the state and the nonce cookie, not by Origin.
  ["/api/connect/callback", { GET: allowAnyOrigin(receiveConnectCallback) }],
  ["/api/session", { POST: requireSameOrigin(signIn), DELETE: requireSameOrigin(signOut) }],
  [
    "/api/connection",
    {
      POST: requireSameOrigin(connectManually),
      GET: allowAnyOrigin(requireSession(readConnection)),
      PUT: requireSameOrigin(requireSession(updateConnection)),
      DELETE: requireSameOrigin(requireSession(disconnectConnection)),
    },
  ],
  ["/api/connection/webhook", { POST: requireSameOrigin(requireSession(recreateWebhook)) }],
  ["/api/treasuries", { GET: allowAnyOrigin(requireSession(readTreasuries)) }],
  ["/api/invoices", { GET: allowAnyOrigin(requireSession(listInvoices)) }],
  // Authenticated by the Holded signature, not by Origin.
  ["/api/webhooks/holded/:connectionId", { POST: allowAnyOrigin(receiveHoldedWebhook) }],
  // Trusts only the payment fetched with the connection's key.
  ["/api/callbacks/monei/:connectionId", { POST: allowAnyOrigin(receiveMoneiCallback) }],
  ["/api/bookings/:paymentId/retry", { POST: requireSameOrigin(requireSession(retryBooking)) }],
  // A plain HTML form POST from the buyer's browser; the signed token is the authority.
  ["/api/pay/:token", { GET: allowAnyOrigin(showPayPage), POST: allowAnyOrigin(payInvoice) }],
];

function matchRoute(path: string) {
  const segments = path.split("/");
  for (const [pattern, methods] of routes) {
    const parts = pattern.split("/");
    if (parts.length !== segments.length) continue;
    let param = "";
    const isMatch = parts.every((part, index) => {
      const segment = segments[index] ?? "";
      if (!part.startsWith(":")) return part === segment;
      param = segment;
      return segment !== "";
    });
    if (isMatch) return { pattern, methods, param };
  }
  return undefined;
}

/** The route pattern a path matches, such as `/api/pay/:token`: a log names it, never the raw path. */
export function readRoutePattern(path: string, publicBaseUrl: string) {
  const basePath = readBasePath(publicBaseUrl);
  return path.startsWith(`${basePath}/`) ? matchRoute(path.slice(basePath.length))?.pattern : undefined;
}

export function createRouter(ctx: AppContext): Router {
  const { env } = ctx;
  const basePath = readBasePath(env.PUBLIC_BASE_URL);

  return async (request) => {
    const path = new URL(request.url).pathname;
    const match = path.startsWith(`${basePath}/`) ? matchRoute(path.slice(basePath.length)) : undefined;
    if (!match) return new Response("Not found", { status: 404 });
    const route = match.methods[request.method];
    if (!route) return fail(405, "Method not allowed.");
    // Checked before the body and the session are read.
    if (route.isGuarded && !isSameOrigin(request, env.PUBLIC_BASE_URL)) return fail(403, "Forbidden.");
    return route.handle(request, ctx, match.param);
  };
}
