import type { Mode } from "../db/connections.ts";

const brokerRefusals = new Map([
  ["not_approved", "Live keys are available after MONEI approves your account."],
  ["master_disallowed", "The main account does not allow this connection."],
  ["no_test_account", "This MONEI account has no test account."],
  ["ineligible", "This MONEI account is ineligible to connect."],
  ["temporarily_unavailable", "MONEI Connect is temporarily unavailable. Try again later."],
]);

// The broker only adds keys, and 20 active keys block every Connect plugin of the account.
export const revokeUnusedKeyHint =
  'MONEI created a "Holded" API key that this connection does not use. Revoke it in MONEI (Configuración → Acceso a API).';
export const revokeOldKeyHint = 'Revoke the previous "Holded" API key in MONEI (Configuración → Acceso a API).';

/** The text for a mode the broker refused; an unknown code is never shown. */
export function describeBrokerRefusal(mode: Mode, code: string | undefined) {
  const label = mode === "live" ? "Live" : "Test";
  const reason = (code && brokerRefusals.get(code)) ?? "MONEI could not complete the connection. Start Connect again.";
  return `${label}: ${reason}`;
}
