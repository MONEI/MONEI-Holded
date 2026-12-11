const webhookPath = "/api/webhooks/holded/";
const quickTunnelHostname = /^[a-z0-9-]+\.trycloudflare\.com$/i;

/**
 * A webhook an earlier local e2e run left: the connector's webhook path on a quick tunnel (each
 * run has a new one). The key could belong to an account with a live connection or other
 * integrations, so nothing else is deleted.
 */
export function isE2eWebhook(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    quickTunnelHostname.test(parsed.hostname) &&
    parsed.pathname.startsWith(webhookPath)
  );
}
