import { AxiosError, AxiosHeaders } from "axios";
import { expect, it } from "vitest";
import { toHoldedError } from "../../src/holded/schemas.ts";
import { sanitizeError } from "../../src/monei/errors.ts";

it("keeps an Axios timeout's Authorization header out of structured logs", () => {
  const key = "pk" + "_test_timeout_fixture";
  const error = new AxiosError("timeout of 8000ms exceeded", "ECONNABORTED", {
    headers: new AxiosHeaders({ Authorization: key }),
  });

  expect(JSON.stringify(sanitizeError(error))).toBe('{"name":"AxiosError"}');
});

// A 403 body names the missing scope; the log keeps that and drops the body, headers and key.
it("logs a Holded error as its status, kind and scope only", () => {
  const error = toHoldedError(
    403,
    new Headers({ "content-type": "application/problem+json" }),
    '{"type":"https://api.holded.com/problems/forbidden","title":"Forbidden","status":403,"detail":"Insufficient permissions: sales:invoices.write required."}',
  );

  expect(JSON.stringify(sanitizeError(error))).toBe(
    '{"name":"HoldedError","status":403,"kind":"refused","scope":"sales:invoices.write"}',
  );
});
