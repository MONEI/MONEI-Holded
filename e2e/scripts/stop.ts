import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { compose, generatedDirectory } from "./compose.ts";
import { readHoldedCallCount } from "./holded.ts";
import { cleanUp, readSeed, seedFile } from "./seed.ts";

const envFile = new URL("../.env", import.meta.url);
// A smoke run against a deployed app, or against the local stack's tunnel, must not stop that stack.
const isRemote = Boolean(process.env.E2E_APP_URL);

async function cleanUpHolded() {
  if (!existsSync(seedFile)) return;
  try {
    await cleanUp(await readSeed());
    await rm(seedFile);
    console.log("Deleted the Holded data of the last run.");
  } finally {
    console.log(`Holded calls: ${readHoldedCallCount()}`);
  }
}

function runCleanUp() {
  if (!existsSync(seedFile)) return true;
  if (!existsSync(envFile)) {
    console.error("e2e/.env is required to delete the Holded data of the last run");
    return false;
  }
  try {
    compose([
      "--env-file", "e2e/.env",
      "run", "-T", "--rm", "--no-deps", "-e", "E2E_APP_URL", "playwright", "node", "scripts/stop.ts", "--clean-up",
    ]);
    return true;
  } catch {
    return false;
  }
}

async function removeGenerated({ keepSeed }: { keepSeed: boolean }) {
  if (!keepSeed) return rm(generatedDirectory, { recursive: true, force: true });
  for (const name of await readdir(generatedDirectory)) {
    if (name !== "seed.json") await rm(new URL(name, generatedDirectory), { recursive: true, force: true });
  }
}

async function stop() {
  const isCleanedUp = runCleanUp();
  if (!isRemote) {
    compose(["down", "--volumes", "--remove-orphans"]);
    await removeGenerated({ keepSeed: !isCleanedUp });
  }
  if (!isCleanedUp) throw new Error("The Holded cleanup failed; the next stop retries it from the seed file");
}

try {
  if (process.argv[2] === "--clean-up") await cleanUpHolded();
  else await stop();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not stop the e2e stack");
  process.exitCode = 1;
}
