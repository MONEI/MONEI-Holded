import { createHmac, timingSafeEqual } from "node:crypto";

const prefix = "sha256=";

/**
 * `x-holded-webhook-signature` is `sha256=` + lowercase hex HMAC-SHA256 of the raw body, keyed
 * with the whole `whsec_…` secret. The delivery date is not signed. Never throws.
 */
export function verifiesHoldedSignature({
  rawBody,
  header,
  secret,
}: {
  rawBody: string;
  header: string | null;
  secret: string;
}): boolean {
  if (!secret || !header?.startsWith(prefix)) return false;
  // Compare the hex text as bytes: hex decoding would drop invalid characters silently.
  const given = Buffer.from(header.slice(prefix.length), "utf8");
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
