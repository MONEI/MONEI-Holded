import { ApiException } from "@monei-js/node-sdk";
import { z } from "zod";
import { HoldedError } from "../holded/schemas.ts";

const httpStatus = z.int().min(100).max(599);
const responseStatus = z.object({ response: z.object({ status: httpStatus }) });
const safeNames = new Set(["AbortError", "AxiosError", "CanceledError", "TimeoutError"]);
const requestId = z.uuid();

// Holds only the status and request id: an axios error of a 401 with no body carries the request headers.
export class MoneiAuthError extends Error {
  override name = "MoneiAuthError";
  readonly statusCode: 401 | 403;
  readonly requestId?: string;

  constructor(statusCode: 401 | 403, cause: unknown) {
    super(`MONEI refused the API key (${statusCode})`);
    this.statusCode = statusCode;
    this.requestId = cause instanceof ApiException ? requestId.safeParse(cause.requestId).data : undefined;
  }
}

export function readMoneiHttpStatus(error: unknown) {
  if (error instanceof MoneiAuthError) return error.statusCode;
  return error instanceof ApiException
    ? httpStatus.safeParse(error.statusCode).data
    : responseStatus.safeParse(error).data?.response.status;
}

export function sanitizeError(error: unknown) {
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
      requestId: requestId.safeParse(error.requestId).data,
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
