import { Monei } from "@monei-js/node-sdk";
import { compose, generatedEnvFile } from "./compose.ts";
import { HoldedApiError, callHolded, readHoldedCallCount } from "./holded.ts";
import { seed } from "./seed.ts";
import { startTunnel, waitForPublicUrl } from "./tunnel.ts";

async function checkCredentials() {
  const apiKey = process.env.MONEI_TEST_API_KEY;
  if (!apiKey) throw new Error("MONEI_TEST_API_KEY is required in e2e/.env");
  if (!apiKey.startsWith("pk_test_")) throw new Error("MONEI_TEST_API_KEY must be a MONEI test key");

  let methods;
  try {
    const monei = new Monei(apiKey, { userAgent: "MONEI/Holded/e2e", timeout: 10_000 });
    methods = await monei.paymentMethods.getAllowed();
  } catch {
    // SDK errors can include authentication headers.
    throw new Error("MONEI did not return the allowed payment methods for the test key");
  }
  if (methods.livemode !== false) throw new Error("MONEI did not return a test-mode account");
  if (!methods.paymentMethods.includes("card")) throw new Error("MONEI test account is missing: card");

  try {
    // A 403 for a missing scope costs no Holded quota.
    await callHolded("GET", "/invoices?limit=1");
  } catch (error) {
    if (!(error instanceof HoldedApiError)) throw error;
    throw new Error(`Holded refused HOLDED_E2E_API_KEY (${error.status}); see e2e/.env.example for its levels`);
  }
}

async function seedHolded() {
  const appUrl = process.env.PUBLIC_BASE_URL;
  if (!appUrl) throw new Error("PUBLIC_BASE_URL must name the app origin to seed Holded");
  const { runId } = await seed(appUrl);
  console.log(`Seeded Holded run ${runId} (numbering series E2E-${runId} and a contact).`);
}

async function start() {
  const remoteOrigin = getRemoteAppOrigin();
  compose([
    "--env-file", "e2e/.env",
    "run", "-T", "--rm", "--no-deps", "playwright", "node", "scripts/start.ts", "--check",
  ]);

  const appUrl = remoteOrigin ?? (await startTunnel());
  if (!remoteOrigin) {
    compose([
      "--file", "compose.yaml", "--file", "e2e/compose.override.yaml",
      "--env-file", ".env", "--env-file", generatedEnvFile,
      "up", "-d", "--wait", "--wait-timeout", "300", "app",
    ]);
  }
  await waitForPublicUrl(`${appUrl}/`);

  compose([
    "--env-file", "e2e/.env",
    "run", "--rm", "--no-deps", "-T", "-e", "E2E_APP_URL", "-e", "PUBLIC_BASE_URL",
    "playwright", "node", "scripts/start.ts", "--seed",
  ], { env: { ...process.env, PUBLIC_BASE_URL: appUrl } });
}

function getRemoteAppOrigin() {
  const value = process.env.E2E_APP_URL;
  if (!value) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new Error("E2E_APP_URL must be an HTTPS origin");
  }
  return url.origin;
}

const step = process.argv[2];
try {
  switch (step) {
    case "--check":
      await checkCredentials();
      break;
    case "--seed":
      await seedHolded();
      break;
    default:
      await start();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start the e2e stack");
  process.exitCode = 1;
} finally {
  if (step) console.log(`Holded calls: ${readHoldedCallCount()}`);
}
