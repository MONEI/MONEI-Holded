import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { compose, generatedDirectory, generatedEnvFile } from "./compose.ts";
import { quickTunnelHostSource } from "./webhooks.ts";

const quickTunnelUrl = new RegExp(String.raw`https://${quickTunnelHostSource}\b`);
export const quickTunnelHost = new RegExp(String.raw`\b${quickTunnelHostSource}\b`, "gi");
const requestFailed = /failed to request quick tunnel|\b429\b/i;
const registrationTimeout = 30_000;
const retryDelays = [15_000, 30_000, 60_000];
const service = "cloudflared";

function readTunnelLogs(options: string[] = []) {
  return compose(["logs", "--no-color", "--no-log-prefix", ...options, service], { capture: true });
}

async function waitForRegistration() {
  const deadline = Date.now() + registrationTimeout;

  while (Date.now() < deadline) {
    const logs = readTunnelLogs();
    if (logs.includes("Registered tunnel connection")) {
      const url = logs.match(quickTunnelUrl)?.[0];
      if (url) return url;
    }
    if (requestFailed.test(logs)) return undefined;
    await setTimeout(1_000);
  }
}

function printTunnelDiagnostics() {
  let logs: string;
  try {
    logs = readTunnelLogs(["--tail", "12"]).trim();
  } catch {
    logs = "Could not read the container logs.";
  }
  const masked = logs.replaceAll(quickTunnelHost, "[masked]");
  console.error(`[${service}] Last log lines:\n${masked || "(no logs)"}`);
}

/** Opens the app's quick tunnel and writes its HTTPS origin as PUBLIC_BASE_URL. */
export async function startTunnel() {
  compose(["up", "-d", service]);
  let url = await waitForRegistration();
  for (const delay of retryDelays) {
    if (url) break;
    console.warn(`[${service}] Quick tunnel did not register. Recreating in ${delay / 1_000}s.`);
    await setTimeout(delay);
    compose(["up", "-d", "--no-deps", "--force-recreate", service]);
    url = await waitForRegistration();
  }
  if (!url) {
    printTunnelDiagnostics();
    throw new Error("Timed out waiting for the Cloudflare quick tunnel to connect");
  }
  await mkdir(generatedDirectory, { recursive: true });
  await writeFile(generatedEnvFile, `PUBLIC_BASE_URL=${url}\n`, { mode: 0o600 });
  return url;
}

export async function waitForPublicUrl(url: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    const ready = response?.ok;
    await response?.body?.cancel();
    if (ready) return;
    await setTimeout(1_000);
  }
  throw new Error("Timed out waiting for the app tunnel to serve HTTP requests");
}
