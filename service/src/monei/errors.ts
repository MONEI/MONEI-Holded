import { ApiException } from "@monei-js/node-sdk";
import { z } from "zod";

const httpStatus = z.int().min(100).max(599);
const responseStatus = z.object({ response: z.object({ status: httpStatus }) });
const requestId = z.uuid();

// Holds only the status and request id: an axios error of a 401 with no body carries the request headers.
export class MoneiAuthError extends Error {
  override name = "MoneiAuthError";
  readonly statusCode: 401 | 403;
  readonly requestId?: string;

  constructor(statusCode: 401 | 403, cause: unknown) {
    super(`MONEI refused the API key (${statusCode})`);
    this.statusCode = statusCode;
    this.requestId = cause instanceof ApiException ? readMoneiRequestId(cause) : undefined;
  }
}

/** MONEI's request id, only when it has the expected form. */
export function readMoneiRequestId(error: ApiException) {
  return requestId.safeParse(error.requestId).data;
}

export function readMoneiHttpStatus(error: unknown) {
  if (error instanceof MoneiAuthError) return error.statusCode;
  return error instanceof ApiException
    ? httpStatus.safeParse(error.statusCode).data
    : responseStatus.safeParse(error).data?.response.status;
}
