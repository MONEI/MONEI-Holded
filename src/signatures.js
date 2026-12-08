import { createHmac, timingSafeEqual } from 'node:crypto';

const hmacHex = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Holded: x-holded-webhook-signature = "sha256=" + hex(HMAC-SHA256(secret, rawBody)) */
export function verifyHolded(rawBody, header, secret) {
  if (!header || !secret) return false;
  const received = String(header).replace(/^sha256=/, '');
  return safeEqual(received, hmacHex(secret, rawBody));
}

/**
 * MONEI: MONEI-Signature = "t=<ts>,v1=<hex>[,v2=<hex>...]", signed payload "<ts>.<rawBody>".
 * v1 is keyed with the account API key, v2 with a signing secret (whsec_/mksec_).
 * With a signing secret only v2 is checked (no fallback to v1). Two v2 values can coexist after a roll.
 */
export function verifyMonei(rawBody, header, { apiKey, signingSecret } = {}) {
  if (!header) return false;
  const parts = { t: [], v1: [], v2: [] };
  for (const el of String(header).split(',')) {
    const i = el.indexOf('=');
    if (i < 0) continue;
    const k = el.slice(0, i).trim();
    if (k in parts) parts[k].push(el.slice(i + 1).trim());
  }
  const ts = parts.t[0];
  if (!ts) return false;
  const [secret, candidates] = signingSecret ? [signingSecret, parts.v2] : [apiKey, parts.v1];
  if (!secret) return false;
  const expected = hmacHex(secret, `${ts}.${rawBody}`);
  return candidates.some((c) => safeEqual(c, expected));
}

/** Signature for public /pay/:invoiceId links, so pay links cannot be forged from an invoice id. */
export const signLink = (invoiceId, secret) => hmacHex(secret, `pay:${invoiceId}`).slice(0, 32);
export const verifyLink = (invoiceId, sig, secret) => !!sig && safeEqual(sig, signLink(invoiceId, secret));
