import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/scan-logs.ts", import.meta.url));
const moneiKey = "pk" + "_test_e2e_fixture";
const holdedKey = "holded-e2e-key-fixture";
const webhookSecret = "whsec" + "_0123456789abcdef0123456789abcdef";
const appHost = "app-tunnel.example.test";
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "holded-scan-test-"));
  mkdirSync(join(directory, ".generated"));
  writeFileSync(join(directory, ".generated/app.env"), `PUBLIC_BASE_URL=https://${appHost}\n`);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function scan(logs = "", args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: directory,
    env: { ...process.env, MONEI_TEST_API_KEY: moneiKey, HOLDED_E2E_API_KEY: holdedKey },
    input: logs,
    encoding: "utf8",
  });
}

function writeTrace(content: string) {
  mkdirSync(join(directory, "test-results"));
  writeFileSync(join(directory, "test-results/trace.zip"), zipSync({ "test.trace": Buffer.from(content) }));
}

it("fails for app log leaks and masks both keys, the webhook secret and the tunnel host in the output", () => {
  const { status, stdout, stderr } = scan(`Log line ${moneiKey} ${holdedKey} ${webhookSecret} ${appHost}`);
  expect(status).toBe(1);
  expect(stdout).toBe("[app] Log line [masked] [masked] [masked] [masked]\n");
  expect(stderr).toContain("App logs contain: MONEI test API key, Holded API key, app tunnel host, Holded webhook secret");
});

it("masks a quick tunnel and both keys in remote runner output before the tunnel file exists", () => {
  rmSync(join(directory, ".generated"), { recursive: true });
  const { status, stdout } = scan(`Setup failed for https://app-fixture.trycloudflare.com with ${moneiKey} ${holdedKey}`, [
    "--runner",
  ]);
  expect(status).toBe(0);
  expect(stdout).toBe("[e2e] Setup failed for https://[masked] with [masked] [masked]\n");
});

it("allows the app tunnel URL and the bare word whsec_ in a trace", () => {
  writeTrace(`Navigated to https://${appHost}/api/pay/token; the secret starts with whsec_`);
  expect(scan().status).toBe(0);
});

it("detects the Holded key inside a compressed trace without printing it", () => {
  writeTrace(`The connect form was filled with ${holdedKey}`);
  const { status, stdout, stderr } = scan();
  expect(status).toBe(1);
  expect(stderr).toContain("Playwright artifacts contain: Holded API key");
  expect(stdout + stderr).not.toContain(holdedKey);
});

it("detects a webhook secret in the HTML report's embedded ZIP without printing it", () => {
  const data = zipSync({ "test.json": Buffer.from(JSON.stringify({ error: webhookSecret })) });
  mkdirSync(join(directory, "playwright-report"));
  writeFileSync(
    join(directory, "playwright-report/index.html"),
    `<template id="playwrightReportBase64">data:application/zip;base64,${Buffer.from(data).toString("base64")}</template>`,
  );
  const { status, stdout, stderr } = scan();
  expect(status).toBe(1);
  expect(stderr).toContain("Playwright artifacts contain: Holded webhook secret");
  expect(stdout + stderr).not.toContain(webhookSecret);
});
