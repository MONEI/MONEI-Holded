import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { verifiesHoldedSignature } from "../../src/holded/signature.ts";

const delivery: { headers: Record<string, string>; body: string; secret: string } = JSON.parse(
  readFileSync(new URL("../fixtures/holded/webhooks/signature.json", import.meta.url), "utf8"),
);
const header = delivery.headers["x-holded-webhook-signature"];
const { body: rawBody, secret } = delivery;

it("verifies a real Holded delivery", () => {
  expect(verifiesHoldedSignature({ rawBody, header, secret })).toBe(true);
});

it("refuses a changed body", () => {
  const changed = rawBody.replace("SPK-2026-001", "SPK-2026-002");
  expect(verifiesHoldedSignature({ rawBody: changed, header, secret })).toBe(false);
});

// The date is not signed, so a sender that signs `<date>.<body>` is not Holded.
it("refuses the HMAC of the date and the body", () => {
  const signed = `${delivery.headers["x-holded-webhook-date"]}.${rawBody}`;
  const dated = `sha256=${createHmac("sha256", secret).update(signed).digest("hex")}`;
  expect(verifiesHoldedSignature({ rawBody, header: dated, secret })).toBe(false);
});

// A connection whose webhook is missing may hold no secret; an empty key must not verify.
it("refuses every header when the secret is empty", () => {
  const emptyKeyed = `sha256=${createHmac("sha256", "").update(rawBody).digest("hex")}`;
  expect(verifiesHoldedSignature({ rawBody, header: emptyKeyed, secret: "" })).toBe(false);
});

it.each([
  ["a header without sha256=", header.replace("sha256=", "")],
  ["an empty header", ""],
  ["a missing header", null],
  ["a value one character short", header.slice(0, -1)],
  ["a multibyte value of the right string length", `${header.slice(0, -1)}é`],
])("refuses %s without throwing", (_case, value) => {
  expect(verifiesHoldedSignature({ rawBody, header: value, secret })).toBe(false);
});
