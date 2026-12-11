import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./specs",
  ...(process.env.E2E_APP_URL
    ? { testMatch: "**/smoke-remote.spec.ts" }
    : { testIgnore: "**/smoke-remote.spec.ts" }),
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    browserName: "chromium",
    trace: "retain-on-failure",
  },
});
