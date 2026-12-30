import type { Mode } from "../db/connections.ts";

const brokerRefusals = new Map([
  ["not_approved", "Live keys are available after MONEI approves your account."],
  ["master_disallowed", "The main account does not allow this connection."],
  ["no_test_account", "This MONEI account has no test account."],
  ["ineligible", "This MONEI account is ineligible to connect."],
  ["blocked", "This MONEI account is blocked. Contact MONEI support."],
  [
    "cap",
    "This MONEI account has too many API keys. In MONEI (Settings → API Access), revoke only keys that you are sure nothing uses, then start Connect again. The connector can use the key of a disconnected connection for up to 90 days.",
  ],
  ["temporarily_unavailable", "MONEI Connect is temporarily unavailable. Try again later."],
]);

// The broker only adds keys, and 20 active keys block every Connect plugin of the account.
export const revokeUnusedKeyHint =
  'MONEI created a "Holded" API key that this connection does not use. Revoke it in MONEI (Settings → API Access).';
// The connector can still use an older key, also after a disconnect, so this never asks to revoke one.
export const possibleKeyHint =
  'MONEI can have created one more "Holded" API key today that nothing uses. Revoke it in MONEI (Settings → API Access) only if you can tell it from the keys that your connections use.';
export const revokeOldKeyHint = 'Revoke the previous "Holded" API key in MONEI (Settings → API Access).';

/** The text for a mode the broker refused; an unknown code is never shown. */
export function describeBrokerRefusal(mode: Mode, code: string | undefined) {
  const label = mode === "live" ? "Live" : "Test";
  const reason = (code && brokerRefusals.get(code)) ?? "MONEI could not complete the connection. Start Connect again.";
  return `${label}: ${reason}`;
}
