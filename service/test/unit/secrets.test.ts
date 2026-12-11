import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { readEnv } from "../../src/env.ts";

function createSecretsWithKey(encryptionKey: string) {
  return createSecrets(
    readEnv({
      STAGE: "local",
      PUBLIC_BASE_URL: "https://app.example.test",
      AWS_REGION: "eu-west-1",
      ENCRYPTION_KEY: encryptionKey,
    }),
  );
}

const secrets = createSecretsWithKey(randomBytes(32).toString("base64url"));

it("refuses a secret encrypted with another key", async () => {
  const other = createSecretsWithKey(randomBytes(32).toString("base64url"));
  const encrypted = await other.encrypt("credential fixture");

  await expect(secrets.decrypt(encrypted)).rejects.toThrow();
});

it("refuses an encrypted secret when one ciphertext byte was altered", async () => {
  const encrypted = await secrets.encrypt("credential fixture");
  expect(await secrets.decrypt(encrypted)).toBe("credential fixture");

  const [version, iv, payload] = encrypted.split(".");
  const bytes = Buffer.from(payload, "base64url");
  bytes[0] ^= 1;
  await expect(
    secrets.decrypt(`${version}.${iv}.${bytes.toString("base64url")}`),
  ).rejects.toThrow();
});

it("derives fixed link and session keys, so pay links already sent keep working", async () => {
  const fixed = createSecretsWithKey("a".repeat(43));

  expect((await fixed.deriveKey("link")).toString("hex")).toBe(
    "240a675dac90a334150642bf3010d8cfeec05742f4fd2595fe411cb4e9d89ff9",
  );
  expect((await fixed.deriveKey("session")).toString("hex")).toBe(
    "09abd845de9fbaec231ee655db3e8cc1b332120bed4c981bdc1b0b40c1e68858",
  );
});
