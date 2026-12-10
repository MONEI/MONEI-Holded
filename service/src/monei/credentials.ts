import type { Mode } from "../db/connections.ts";
import type { Deadline } from "../deadline.ts";
import { createMoneiClient } from "./client.ts";
import { MoneiAuthError } from "./errors.ts";

export function readMoneiKeyMode(key: string): Mode | undefined {
  if (key.startsWith("pk_test_")) return "test";
  if (key.startsWith("pk_live_")) return "live";
  return undefined;
}

/**
 * The account and mode of a typed MONEI key, or the refusal to show. A MONEI failure other than
 * a refused key is thrown, so the caller does not read an outage as a wrong key.
 */
export async function verifyMoneiKey(
  key: string,
  deadline?: Deadline,
): Promise<{ accountId: string; mode: Mode } | { error: string }> {
  const mode = readMoneiKeyMode(key);
  if (!mode) return { error: "Use a MONEI API key that starts with pk_test_ or pk_live_." };

  let allowed;
  try {
    allowed = await createMoneiClient(key, deadline).getAllowed();
  } catch (error) {
    if (error instanceof MoneiAuthError) return { error: "MONEI refused the API key." };
    throw error;
  }
  if (allowed.livemode !== (mode === "live")) {
    return { error: "The MONEI account mode does not match the API key." };
  }
  return { accountId: allowed.accountId, mode };
}
