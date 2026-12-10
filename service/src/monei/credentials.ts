import type { Mode } from "../db/connections.ts";

export function readMoneiKeyMode(key: string): Mode | undefined {
  if (key.startsWith("pk_test_")) return "test";
  if (key.startsWith("pk_live_")) return "live";
  return undefined;
}
