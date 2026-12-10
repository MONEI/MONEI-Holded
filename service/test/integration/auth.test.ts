import { expect, it } from "vitest";
import { useApiServer } from "./apiServer.ts";

const { call, seedConnection, buildCookie, connections } = useApiServer();

// Every route that acts on a connection; later tasks add theirs.
it.each([
  ["GET", "/api/connection"],
  ["PUT", "/api/connection"],
  ["DELETE", "/api/connection"],
  ["POST", "/api/connection/webhook"],
  ["GET", "/api/treasuries"],
])("answers 401 to %s %s without a session", async (method, path) => {
  const response = await call(method, path, { body: method === "PUT" ? { treasuryId: "507f1f77bcf86cd799439011" } : undefined });

  expect(response.status).toBe(401);
});

it.each(["GET", "PUT"])("answers 401 to %s /api/connection for a disconnected connection's cookie", async (method) => {
  const { connectionId } = await seedConnection();
  const cookie = await buildCookie(connectionId);
  await connections.disconnect(connectionId);

  const response = await call(method, "/api/connection", {
    cookie,
    body: method === "PUT" ? { treasuryId: "507f1f77bcf86cd799439011" } : undefined,
  });

  expect(response.status).toBe(401);
});
