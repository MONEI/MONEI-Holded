import type { AppTable } from "../db/table.ts";
import type { Env } from "../env.ts";
import {
  connectManually,
  disconnectConnection,
  readConnection,
  recreateWebhook,
  updateConnection,
} from "../handlers/connection.ts";
import { type AppContext, createAppContext } from "../handlers/context.ts";
import { requireSession, signIn, signOut } from "../handlers/session.ts";
import { readTreasuries } from "../handlers/treasuries.ts";
import { fail } from "../http/respond.ts";
import { isSameOrigin } from "../http/writeGuard.ts";

export type Router = (request: Request) => Promise<Response>;
type Handler = (request: Request, ctx: AppContext) => Promise<Response>;
type Route = { handle: Handler; isGuarded: boolean };

const requireSameOrigin = (handle: Handler): Route => ({ handle, isGuarded: true });
const allowAnyOrigin = (handle: Handler): Route => ({ handle, isGuarded: false });

const routes = new Map<string, Partial<Record<string, Route>>>([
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
]);

export function createRouter({ env, table }: { env: Env; table: AppTable }): Router {
  const ctx = createAppContext(env, table);
  const basePath = new URL(env.PUBLIC_BASE_URL).pathname.replace(/\/$/, "");

  return async (request) => {
    const path = new URL(request.url).pathname;
    const methods = path.startsWith(`${basePath}/`) ? routes.get(path.slice(basePath.length)) : undefined;
    if (!methods) return new Response("Not found", { status: 404 });
    const route = methods[request.method];
    if (!route) return fail(405, "Method not allowed.");
    // Checked before the body and the session are read.
    if (route.isGuarded && !isSameOrigin(request, env.PUBLIC_BASE_URL)) return fail(403, "Forbidden.");
    return route.handle(request, ctx);
  };
}
