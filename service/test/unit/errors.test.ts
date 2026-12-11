import { AxiosError, AxiosHeaders } from "axios";
import { expect, it, vi } from "vitest";
import { toHoldedError } from "../../src/holded/schemas.ts";
import { log } from "../../src/log.ts";

function readLoggedError(error: unknown): unknown {
  const write = vi.spyOn(console, "error").mockImplementation(() => undefined);
  log("error", "test_failed", {}, error);
  const [line] = write.mock.calls.at(-1) ?? [];
  write.mockRestore();
  return (JSON.parse(String(line)) as { error: unknown }).error;
}

it("keeps an Axios timeout's Authorization header out of structured logs", () => {
  const key = "pk" + "_test_timeout_fixture";
  const error = new AxiosError("timeout of 8000ms exceeded", "ECONNABORTED", {
    headers: new AxiosHeaders({ Authorization: key }),
  });

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"AxiosError"}');
});

// A 403 body names the missing scope; the log keeps that and drops the body, headers and key.
it("logs a Holded error as its status, kind and scope only", () => {
  const error = toHoldedError(
    403,
    new Headers({ "content-type": "application/problem+json" }),
    '{"type":"https://api.holded.com/problems/forbidden","title":"Forbidden","status":403,"detail":"Insufficient permissions: sales:invoices.write required."}',
  );

  expect(JSON.stringify(readLoggedError(error))).toBe(
    '{"name":"HoldedError","status":403,"kind":"refused","scope":"sales:invoices.write"}',
  );
});
