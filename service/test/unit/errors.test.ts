import { AxiosError, AxiosHeaders } from "axios";
import { expect, it } from "vitest";
import { sanitizeError } from "../../src/monei/errors.ts";

it("keeps an Axios timeout's Authorization header out of structured logs", () => {
  const key = "pk" + "_test_timeout_fixture";
  const error = new AxiosError("timeout of 8000ms exceeded", "ECONNABORTED", {
    headers: new AxiosHeaders({ Authorization: key }),
  });

  expect(JSON.stringify(sanitizeError(error))).toBe('{"name":"AxiosError"}');
});
