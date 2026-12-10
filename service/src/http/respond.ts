import type { z } from "zod";
import { HoldedError } from "../holded/schemas.ts";
import { log } from "../log.ts";
import { readMoneiHttpStatus } from "../monei/errors.ts";

const axiosErrorNames = new Set(["AxiosError", "CanceledError"]);

export function respondJson(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { "cache-control": "no-store", ...headers } });
}

export function respondNoContent(headers: Record<string, string> = {}) {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store", ...headers } });
}

export function fail(status: number, error: string) {
  return respondJson({ error }, status);
}

export async function readBody<Schema extends z.ZodType>(request: Request, schema: Schema) {
  return schema.safeParse(await request.json().catch(() => undefined)).data;
}

/**
 * A Holded or MONEI failure that the route did not turn into a refusal. The merchant can try
 * again; a transient failure must never read as a wrong key.
 */
export function failUpstream(event: string, ids: Record<string, string | undefined>, error: unknown) {
  if (error instanceof HoldedError) {
    log("warning", event, ids, error);
    return error.kind === "retryable" || error.kind === "monthLimit"
      ? fail(503, "Holded is not available right now. Try again later.")
      : fail(502, "Holded gave an unexpected answer. Try again later.");
  }
  // A deadline abort reaches here as axios's CanceledError, with no status.
  if (readMoneiHttpStatus(error) !== undefined || (error instanceof Error && axiosErrorNames.has(error.name))) {
    log("warning", event, ids, error);
    return fail(502, "MONEI is not available right now. Try again later.");
  }
  throw error;
}
