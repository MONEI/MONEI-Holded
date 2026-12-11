import { ApiException } from "@monei-js/node-sdk";
import { HoldedError } from "./holded/schemas.ts";
import { MoneiAuthError, readMoneiHttpStatus, readMoneiRequestId } from "./monei/errors.ts";

const safeNames = new Set(["AbortError", "AxiosError", "CanceledError", "TimeoutError"]);

// The log's redaction rule: named fields only, never a body, a header or a key.
function sanitizeError(error: unknown) {
  if (error instanceof HoldedError) {
    return {
      name: error.name,
      status: error.status,
      kind: error.kind,
      retryAt: error.retryAt,
      scope: error.scope,
      event: error.event,
    };
  }
  if (error instanceof MoneiAuthError) {
    return { name: error.name, statusCode: error.statusCode, requestId: error.requestId };
  }
  if (error instanceof ApiException) {
    const statusCode = readMoneiHttpStatus(error);
    return {
      name: "ApiException",
      status: error.status === "ERROR" ? error.status : undefined,
      statusCode,
      requestId: readMoneiRequestId(error),
      // MONEI 400 messages name the refused rule and field ("The order \"<id>\" has already been paid",
      // "Invalid email address at \"customer.email\""), never the submitted value. Others may echo input.
      message: statusCode === 400 ? error.message : undefined,
    };
  }

  return {
    name: error instanceof Error && safeNames.has(error.name) ? error.name : "Error",
    status: readMoneiHttpStatus(error),
  };
}

export function log(
  level: "debug" | "info" | "warning" | "error" | "critical",
  event: string,
  ids: Record<string, string | undefined>,
  error?: unknown,
) {
  const entry = JSON.stringify({
    level,
    event,
    ...ids,
    error: error === undefined ? undefined : sanitizeError(error),
  });
  if (level === "debug") console.debug(entry);
  else if (level === "info") console.info(entry);
  else console.error(entry);
}

export function logUnhandledRequest(path: string | undefined, error: unknown) {
  const isMoneyRequest = /\/api\/(?:callbacks\/monei\/|pay\/)/.test(path?.split("?", 1)[0] ?? "");
  log(isMoneyRequest ? "critical" : "error", "request_failed", {}, error);
}
