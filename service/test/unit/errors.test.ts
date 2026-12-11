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

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"AxiosError","code":"ECONNABORTED"}');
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

// A client that drops the connection mid-response fails the Node entry's pipeline with this code.
it("logs a Node error by its code, without its message", () => {
  const error = Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"Error","code":"ERR_STREAM_PREMATURE_CLOSE"}');
});

it("drops an error code that is not a constant name", () => {
  const error = Object.assign(new Error("Refused"), { code: "pk" + "_test_echoed_value" });

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"Error"}');
});
