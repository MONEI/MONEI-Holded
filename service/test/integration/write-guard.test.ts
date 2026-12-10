import { expect, it } from "vitest";
import { publicBaseUrl, useApiServer } from "./apiServer.ts";

const { call } = useApiServer();

it.each([
  ["another site", "https://evil.test"],
  ["a sibling host that starts with ours", `${publicBaseUrl}.evil.test`],
  ["no Origin", undefined],
  ["a null Origin", "null"],
])("refuses POST /api/session from %s", async (_case, origin) => {
  const response = await call("POST", "/api/session", { origin, body: {} });

  expect(response.status).toBe(403);
});

it("lets POST /api/session through from our own origin", async () => {
  // An empty body reaches the input check, past the guard.
  const response = await call("POST", "/api/session", { origin: publicBaseUrl, body: {} });

  expect(response.status).toBe(400);
});

// No cookie is sent: the guard answers before the session check.
it.each([
  ["DELETE", "/api/session"],
  ["POST", "/api/connect/start"],
  ["POST", "/api/connection"],
  ["PUT", "/api/connection"],
  ["DELETE", "/api/connection"],
  ["POST", "/api/connection/webhook"],
  ["POST", "/api/bookings/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678/retry"],
])("refuses %s %s from another site", async (method, path) => {
  const response = await call(method, path, { origin: "https://evil.test", body: {} });

  expect(response.status).toBe(403);
});
