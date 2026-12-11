import { randomUUID } from "node:crypto";
import { DeleteTableCommand } from "@aws-sdk/client-dynamodb";
import { afterAll, beforeAll } from "vitest";
import { createTable, ensureLocalTable } from "../../src/db/table.ts";
import { readEnv } from "../../src/env.ts";

export function useLocalTable() {
  const tableName = `holded-monei-test-${randomUUID()}`;
  const env = readEnv({
    STAGE: "local",
    PUBLIC_BASE_URL: "https://app.example.test",
    AWS_REGION: "eu-west-1",
    DYNAMODB_ENDPOINT: process.env.DYNAMODB_ENDPOINT,
    ENCRYPTION_KEY: "a".repeat(43),
  });
  const table = createTable(env, tableName);
  const client = table.getDocumentClient();

  beforeAll(async () => {
    if (!env.DYNAMODB_ENDPOINT)
      throw new Error("DYNAMODB_ENDPOINT is required for integration tests");
    await ensureLocalTable(table);
  });
  afterAll(async () => {
    try {
      if (env.DYNAMODB_ENDPOINT)
        await client.send(new DeleteTableCommand({ TableName: tableName }));
    } finally {
      client.destroy();
    }
  });

  return table;
}
