import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { expect, it } from "vitest";
import { createLocks } from "../../src/db/locks.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const client = table.getDocumentClient();
const locks = createLocks(table);

it("lets only one concurrent worker act on an invoice", async () => {
  const leases = await Promise.all([
    locks.take("connection", "concurrent-invoice"),
    locks.take("connection", "concurrent-invoice"),
  ]);
  expect(leases.filter(Boolean)).toHaveLength(1);
});

it("acquires an expired row without waiting for DynamoDB TTL cleanup", async () => {
  await client.send(
    new PutCommand({
      TableName: table.getName(),
      Item: {
        PK: "LOCK#connection#expired-invoice",
        SK: "LOCK",
        expiresAt: Math.floor(Date.now() / 1000) - 10,
      },
    }),
  );

  const replacement = await locks.take("connection", "expired-invoice");
  if (!replacement) throw new Error("Replacement lease was not acquired");
  expect(await locks.take("connection", "expired-invoice")).toBeUndefined();
  await replacement.release();
  const next = await locks.take("connection", "expired-invoice");
  if (!next) throw new Error("Lease was not available after release");
  await next.release();
});

it("keeps a successor's lock when an earlier worker releases its expired lease", async () => {
  const original = await locks.take("connection", "reclaimed-invoice");
  if (!original) throw new Error("First lease was not acquired");

  await client.send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: "LOCK#connection#reclaimed-invoice", SK: "LOCK" },
      UpdateExpression: "SET expiresAt = :past",
      ExpressionAttributeValues: { ":past": Math.floor(Date.now() / 1000) - 10 },
    }),
  );
  const successor = await locks.take("connection", "reclaimed-invoice");
  if (!successor) throw new Error("Replacement lease was not acquired");

  await original.release();
  expect(await locks.take("connection", "reclaimed-invoice")).toBeUndefined();
});
