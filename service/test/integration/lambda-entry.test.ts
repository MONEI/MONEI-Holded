import { createHmac, randomUUID } from "node:crypto";
import { DeleteTableCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2, ScheduledEvent } from "aws-lambda";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createBookings } from "../../src/db/bookings.ts";
import { createConnections } from "../../src/db/connections.ts";
import { createInvoices } from "../../src/db/invoices.ts";
import { createPayments } from "../../src/db/payments.ts";
import { createTable, ensureLocalTable } from "../../src/db/table.ts";
import type * as LambdaEntry from "../../src/entries/lambda.ts";
import { createPayLinks } from "../../src/payLink.ts";
import { createSessions } from "../../src/session.ts";
import { holdedApi, publicBaseUrl, testEnv } from "./apiServer.ts";
import {
  buildPayment,
  holdedKey,
  invoiceId,
  mockBookingPost,
  mockInvoice,
  mockPayment,
  moneiKey,
  paymentId,
} from "./paidInvoice.ts";

if (!testEnv.DYNAMODB_ENDPOINT) throw new Error("DYNAMODB_ENDPOINT is required for integration tests");
// This file empties and drops holded-monei-local, the make dev and e2e table. Thrown here, before
// any hook exists: afterAll still runs when beforeAll throws.
if (new URL(testEnv.DYNAMODB_ENDPOINT).hostname === "dynamodb-local") {
  throw new Error("Run with DYNAMODB_ENDPOINT=http://dynamodb-test:8000 (make test), not the dev table");
}

// The entry reads process.env and uses the stage's default table name, as in AWS.
const table = createTable(testEnv);
const secrets = createSecrets(testEnv);
const connections = createConnections(table);
const invoices = createInvoices(table);
const payments = createPayments(table);
const bookings = createBookings(table);
let entry: typeof LambdaEntry;

beforeAll(async () => {
  await ensureLocalTable(table);
  vi.stubEnv("STAGE", testEnv.STAGE);
  vi.stubEnv("PUBLIC_BASE_URL", testEnv.PUBLIC_BASE_URL);
  vi.stubEnv("AWS_REGION", testEnv.AWS_REGION);
  vi.stubEnv("DYNAMODB_ENDPOINT", testEnv.DYNAMODB_ENDPOINT);
  // compose passes the dev .env key; sealed test values need this one.
  vi.stubEnv("ENCRYPTION_KEY", testEnv.ENCRYPTION_KEY);
  vi.stubEnv("HOLDED_API_URL", holdedApi);
  vi.stubEnv("MONEI_CONNECT_URL", "https://oauth.monei.com");
  entry = await import("../../src/entries/lambda.ts");
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local|dynamodb-test):\d+$/);
});

// The sweep lists every connection of the table: each test starts from an empty one.
afterEach(async () => {
  nock.cleanAll();
  vi.restoreAllMocks();
  for (const { connectionId } of await connections.list()) {
    await connections.disconnect(connectionId);
    while ((await connections.purgeBatch(connectionId, 500)) === "more");
  }
});

afterAll(async () => {
  vi.unstubAllEnvs();
  nock.enableNetConnect();
  const client = table.getDocumentClient();
  try {
    await client.send(new DeleteTableCommand({ TableName: table.getName() }));
  } finally {
    client.destroy();
  }
});

function buildEvent(
  method: string,
  path: string,
  { query = "", headers = {}, cookies, body }: { query?: string; headers?: Record<string, string>; cookies?: string[]; body?: string } = {},
): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: query,
    headers,
    cookies,
    // API Gateway encodes every non-text body; the webhook signature covers these exact bytes.
    body: body === undefined ? undefined : Buffer.from(body, "utf8").toString("base64"),
    isBase64Encoded: body !== undefined,
    requestContext: {
      accountId: "fixture",
      apiId: "fixture",
      domainName: "app.example.test",
      domainPrefix: "app",
      requestId: "fixture",
      routeKey: "$default",
      stage: "$default",
      time: "10/Dec/2026:00:00:00 +0000",
      timeEpoch: 1796860800000,
      http: { method, path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "test" },
    },
  };
}

async function seedConnection(mode: "test" | "live" = "test") {
  const moneiAccountId = `acct-${randomUUID()}`;
  const connectionId = await connections.create({
    moneiAccountId,
    mode,
    moneiKey: await secrets.encrypt(moneiKey),
    holdedKey: await secrets.encrypt(holdedKey),
  });
  if (!connectionId) throw new Error("Connection was not created");
  return { connectionId, moneiAccountId };
}

async function seedPaidInvoice() {
  const seeded = await seedConnection();
  await invoices.upsertFromWebhook(seeded.connectionId, invoiceId, "F-2026-001");
  await payments.record(seeded.connectionId, paymentId, invoiceId);
  return seeded;
}

it("passes a base64 webhook body to the route byte for byte, so its signature verifies", async () => {
  const secret = "whsec_lambda_entry";
  const { connectionId } = await seedConnection();
  await connections.update(connectionId, { webhook: { id: "6b1ae04e19f5b836f2041ec1", secret: await secrets.encrypt(secret) } });
  // A non-ASCII number: a latin1 or double decode changes the bytes and the signature fails.
  const body = JSON.stringify({ id: invoiceId, type: "invoice", documentNumber: "FAC-2026-Ñ01", isDraft: false });
  const signature = createHmac("sha256", secret).update(Buffer.from(body, "utf8")).digest("hex");

  const result = await entry.handler(
    buildEvent("POST", `/api/webhooks/holded/${connectionId}`, {
      headers: {
        "content-type": "application/json",
        "x-holded-webhook-event": "invoice.approve",
        "x-holded-webhook-signature": `sha256=${signature}`,
      },
      body,
    }),
  );

  expect(result.statusCode).toBe(200);
  expect((await invoices.get(connectionId, invoiceId))?.documentNumber).toBe("FAC-2026-Ñ01");
});

it("returns both Set-Cookie values of the Connect callback as separate cookies", async () => {
  const { connectionId, moneiAccountId } = await seedConnection();
  const session = (await createSessions(secrets).createSessionCookie(connectionId)).split(";")[0] ?? "";
  const start = await entry.handler(
    buildEvent("POST", "/api/connect/start", {
      headers: { "content-type": "application/json", origin: publicBaseUrl },
      cookies: [session],
      body: "{}",
    }),
  );
  expect(start.statusCode).toBe(200);
  const state = new URL((JSON.parse(String(start.body)) as { url: string }).url).searchParams.get("state") ?? "";
  const nonce = start.cookies?.[0]?.split(";")[0] ?? "";
  const newKey = "mk" + "_fixture_test_lambda";
  nock("https://oauth.monei.com")
    .post("/integrations/token")
    .reply(200, { test: { apiKey: newKey, accountId: moneiAccountId, signingSecret: "mk" + "sec_fixture" } });

  const result = await entry.handler(
    buildEvent("GET", "/api/connect/callback", {
      query: new URLSearchParams({ state, code: "broker-authorization-code" }).toString(),
      cookies: [nonce],
    }),
  );

  expect(result.statusCode).toBe(200);
  expect(result.headers).not.toHaveProperty("set-cookie");
  expect(result.cookies).toHaveLength(2);
  expect(result.cookies?.[0]).toBe(`__Host-holded-connect-${state}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  expect(await createSessions(secrets).readSessionCookie(result.cookies?.[1] ?? null)).toBe(connectionId);
});

it("answers 500 and logs critical when the MONEI callback cannot write the booking marker", async () => {
  const { connectionId, moneiAccountId } = await seedPaidInvoice();
  mockPayment(buildPayment(moneiAccountId));
  const send = DynamoDBDocumentClient.prototype.send as (this: DynamoDBDocumentClient, command: unknown) => Promise<unknown>;
  vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(function (this: DynamoDBDocumentClient, command: unknown) {
    return command instanceof PutCommand && String(command.input.Item?.SK).startsWith("BOOK#")
      ? Promise.reject(new Error("Table unavailable"))
      : send.call(this, command);
  } as typeof DynamoDBDocumentClient.prototype.send);
  const logs = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const result = await entry.handler(
    buildEvent("POST", `/api/callbacks/monei/${connectionId}`, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: paymentId, status: "SUCCEEDED" }),
    }),
  );

  expect(result.statusCode).toBe(500);
  const entries = logs.mock.calls.map(([line]) => JSON.parse(String(line)) as { level: string; event: string });
  expect(entries).toContainEqual(
    expect.objectContaining({
      level: "critical",
      event: "request_failed",
      method: "POST",
      route: "/api/callbacks/monei/:connectionId",
    }),
  );
});

// The pay token is the buyer's credential: the failure log names the route pattern, never the path.
it("logs a failed pay request by its route pattern, without the pay token", async () => {
  const { connectionId } = await seedPaidInvoice();
  const token = await createPayLinks(secrets).createPayToken({ connectionId, invoiceId });
  vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockRejectedValue(new Error("Table unavailable"));
  const logs = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const result = await entry.handler(buildEvent("GET", `/api/pay/${token}`));

  expect(result.statusCode).toBe(500);
  const lines = logs.mock.calls.map(([line]) => String(line));
  expect(lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
    expect.objectContaining({ level: "critical", event: "request_failed", method: "GET", route: "/api/pay/:token" }),
  );
  expect(lines.join("\n")).not.toContain(token);
});

it("books a due row when the schedule fires", async () => {
  const { connectionId, moneiAccountId } = await seedPaidInvoice();
  await bookings.markToBook(connectionId, paymentId, { invoiceId, amount: 12100, method: "card", paidAt: Date.now() });
  mockPayment(buildPayment(moneiAccountId));
  mockInvoice();
  const posts = mockBookingPost();
  const event: ScheduledEvent = {
    version: "0",
    id: "fixture",
    "detail-type": "Scheduled Event",
    source: "aws.events",
    account: "000000000000",
    time: "2026-12-10T23:45:00Z",
    region: "eu-west-1",
    resources: ["arn:aws:events:eu-west-1:000000000000:rule/holded-monei-dev-sweep"],
    detail: {},
  };

  await entry.sweep(event);

  expect(posts).toHaveLength(1);
  expect((await bookings.get(connectionId, paymentId))?.state).toBe("booked");
});
