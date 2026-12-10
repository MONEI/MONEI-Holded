import { failUpstream, respondJson } from "../http/respond.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";
import type { Connection } from "./session.ts";

export async function readTreasuries(_request: Request, ctx: AppContext, connection: Connection) {
  const holded = ctx.openHolded(await ctx.secrets.decrypt(connection.holdedKey), createRequestDeadline());
  try {
    return respondJson({ treasuries: await holded.listTreasuries() });
  } catch (error) {
    return failUpstream("treasuries_failed", { connectionId: connection.connectionId }, error);
  }
}
