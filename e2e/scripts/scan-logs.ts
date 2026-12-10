import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { parseEnv } from "node:util";
import { unzipSync } from "fflate";
import { quickTunnelHost } from "./tunnel.ts";

type SensitiveValue = readonly [label: string, value: string];

const isRunnerOnly = process.argv[2] === "--runner";
const artifactDirectories = isRunnerOnly ? [".generated/smoke-results"] : ["playwright-report", "test-results"];
const reportDataTag = '<template id="playwrightReportBase64">data:application/zip;base64,';
const webhookSecretLabel = "Holded webhook secret";
// Holded webhook secrets are `whsec_` and 64 characters; the shorter word alone is not a secret.
const webhookSecret = /whsec_[\w-]{16,}/g;

function hasWebhookSecret(content: string) {
  return content.search(webhookSecret) !== -1;
}

function artifactLeaks(values: SensitiveValue[]) {
  const findings = new Set<string>();

  function inspect(name: string, data: Buffer) {
    for (const [label, value] of values) {
      if (name.includes(value) || data.includes(value)) findings.add(label);
    }
    if (hasWebhookSecret(data.toString("latin1"))) findings.add(webhookSecretLabel);

    if (name.endsWith(".zip")) {
      inspectArchive(data);
    } else if (name === "index.html") {
      // Playwright embeds the report JSON as a base64 ZIP in the HTML.
      const html = data.toString("utf8");
      const marker = html.indexOf(reportDataTag);
      if (marker === -1) return;
      const start = marker + reportDataTag.length;
      const end = html.indexOf("</template>", start);
      if (end === -1) throw new Error("Incomplete Playwright report");
      inspectArchive(Buffer.from(html.slice(start, end), "base64"));
    }
  }

  function inspectArchive(data: Buffer) {
    for (const [name, content] of Object.entries(unzipSync(data))) {
      inspect(name, Buffer.from(content));
    }
  }

  for (const directory of artifactDirectories.filter((path) => existsSync(path))) {
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) inspect(entry.name, readFileSync(join(entry.parentPath, entry.name)));
    }
  }

  return [...findings];
}

function printMaskedLogs(source: string, logs: string, values: SensitiveValue[]) {
  let masked = logs;
  for (const [, value] of values) masked = masked.replaceAll(value, "[masked]");
  masked = masked.replaceAll(webhookSecret, "[masked]").replaceAll(quickTunnelHost, "[masked]");
  for (const line of masked.trimEnd().split("\n")) {
    if (line) console.log(`[${source}] ${line}`);
  }
}

async function scan() {
  const { MONEI_TEST_API_KEY: moneiKey, HOLDED_E2E_API_KEY: holdedKey } = process.env;
  if (!moneiKey || !holdedKey) {
    console.error("MONEI_TEST_API_KEY and HOLDED_E2E_API_KEY are required to scan the e2e output");
    return false;
  }

  const stdin = await text(process.stdin);
  const appLogs = isRunnerOnly ? "" : stdin;
  const runnerLogs = isRunnerOnly ? stdin : process.argv[2] ? readFileSync(process.argv[2], "utf8") : "";
  const tunnelPath = ".generated/app.env";
  const tunnels = existsSync(tunnelPath) ? parseEnv(readFileSync(tunnelPath, "utf8")) : {};

  const keys: SensitiveValue[] = [
    ["MONEI test API key", moneiKey],
    ["Holded API key", holdedKey],
  ];
  // Traces always hold the tunnel URL; only the app logs must not.
  const appChecks = [...keys];
  if (tunnels.PUBLIC_BASE_URL) appChecks.push(["app tunnel host", new URL(tunnels.PUBLIC_BASE_URL).hostname]);
  printMaskedLogs("e2e", runnerLogs, appChecks);
  printMaskedLogs("app", appLogs, appChecks);

  const logFindings = appChecks.filter(([, value]) => appLogs.includes(value)).map(([label]) => label);
  if (hasWebhookSecret(appLogs)) logFindings.push(webhookSecretLabel);
  if (logFindings.length) console.error(`App logs contain: ${logFindings.join(", ")}`);

  const artifactFindings = artifactLeaks(keys);
  if (artifactFindings.length) console.error(`Playwright artifacts contain: ${artifactFindings.join(", ")}`);

  return !logFindings.length && !artifactFindings.length;
}

try {
  if (!(await scan())) process.exitCode = 1;
} catch {
  // Parsing errors can include the input being scanned.
  console.error("Could not scan the e2e logs and Playwright artifacts");
  process.exitCode = 1;
}
