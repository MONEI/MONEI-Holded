import { expect, it } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { readEnv } from "../../src/env.ts";
import { createPayLinks } from "../../src/payLink.ts";

const { createPayToken, readPayToken } = createPayLinks(
  createSecrets(
    readEnv({
      STAGE: "local",
      PUBLIC_BASE_URL: "https://app.example.test",
      AWS_REGION: "eu-west-1",
      ENCRYPTION_KEY: "a".repeat(43),
    }),
  ),
);

const target = {
  connectionId: "0b8f3c1e-5a2d-4e6f-9a7b-1c2d3e4f5a6b",
  invoiceId: "6b1ae08e8f2124474a0fda3b",
};

// Computed outside the module (node:crypto HKDF + HMAC). Links never expire, so a format or
// derivation change would break every link a merchant has already sent.
const pinnedToken = // ggignore: signed with the test key
  "eyJjb25uZWN0aW9uSWQiOiIwYjhmM2MxZS01YTJkLTRlNmYtOWE3Yi0xYzJkM2U0ZjVhNmIiLCJpbnZvaWNlSWQiOiI2YjFhZTA4ZThmMjEyNDQ3NGEwZmRhM2IifQ" +
  ".HTumiuj6XbMZnUnS7qRKu_ruZjp8EAvmFzWXuGWVOQc";

it("creates the pinned token and reads it back", async () => {
  expect(await createPayToken(target)).toBe(pinnedToken);
  expect(await readPayToken(pinnedToken)).toEqual(target);
});

it("refuses a token whose payload was changed", async () => {
  const [body, mac] = pinnedToken.split(".");
  const bytes = Buffer.from(body, "base64url");
  bytes[bytes.length - 3] ^= 1;

  expect(await readPayToken(`${bytes.toString("base64url")}.${mac}`)).toBeUndefined();
});

it("refuses a token whose HMAC was changed", async () => {
  const [body, mac] = pinnedToken.split(".");
  const bytes = Buffer.from(mac, "base64url");
  bytes[0] ^= 1;

  expect(await readPayToken(`${body}.${bytes.toString("base64url")}`)).toBeUndefined();
});

it.each([
  ["a truncated token", pinnedToken.slice(0, -1)],
  ["non-base64 text", "not a token!"],
  ["a bare invoice id", target.invoiceId],
])("refuses %s without throwing", async (_case, token) => {
  expect(await readPayToken(token)).toBeUndefined();
});
