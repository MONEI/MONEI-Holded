const webhookPath = "/api/webhooks/holded/";
const quickTunnelHostname = /^[a-z0-9-]+\.trycloudflare\.com$/i;

/**
 * A webhook an e2e run made: the connector's webhook path on a quick tunnel (each local run has a
 * new one) or on this run's app. The key could belong to an account whose other integrations
 * have webhooks, so nothing else is deleted.
 */
export function isE2eWebhook(url: string, appUrl: string) {
  if (url.startsWith(`${appUrl.replace(/\/$/, "")}${webhookPath}`)) return true;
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
