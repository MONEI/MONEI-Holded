import { CanceledError } from "axios";
import { expect, it, vi } from "vitest";
import { failUpstream } from "../../src/http/respond.ts";

// The MONEI client aborts a call at the request deadline; that must read as an outage, not a 500.
it("answers 502 to a MONEI call cut by the deadline", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const response = failUpstream("test_failed", {}, new CanceledError());

  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "MONEI is not available right now. Try again later." });
});
