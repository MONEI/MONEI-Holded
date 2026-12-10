import { createTable, ensureLocalTable } from "../db/table.ts";
import { readEnv } from "../env.ts";
import { createAppContext } from "../handlers/context.ts";
import { runSweep } from "../handlers/sweep.ts";
import { log } from "../log.ts";
import { createNodeServer } from "./http.ts";
import { createRouter } from "./router.ts";

// The deployed schedule (serverless.yml) runs the sweep at the same rate.
const SWEEP_INTERVAL_MS = 15 * 60_000;

if (import.meta.main) {
  const env = readEnv();
  const table = createTable(env);
  if (env.STAGE === "local" && env.DYNAMODB_ENDPOINT) {
    await ensureLocalTable(table);
  }
  createNodeServer({ env, router: createRouter({ env, table }) }).listen(env.PORT, "0.0.0.0");

  const ctx = createAppContext(env, table);
  setInterval(() => {
    // An unhandled rejection would stop the dev and e2e server.
    runSweep(ctx).catch((error: unknown) => log("error", "sweep_failed", {}, error));
  }, SWEEP_INTERVAL_MS);
}
