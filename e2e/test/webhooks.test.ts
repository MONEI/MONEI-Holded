import { expect, it } from "vitest";
import { isE2eWebhook } from "../scripts/webhooks.ts";

const appUrl = "https://holded.example.com/connector";

// The e2e key may be pasted from an account where other integrations keep their own webhooks.
it.each([
  ["an earlier run's quick tunnel", "https://old-run-fixture.trycloudflare.com/api/webhooks/holded/c1", true],
  ["this run's app under its base path", "https://holded.example.com/connector/api/webhooks/holded/c1", true],
  ["another integration on the account", "https://hooks.zapier.com/hooks/catch/1/abc", false],
  ["another path on a quick tunnel", "https://other-fixture.trycloudflare.com/hooks/holded/c1", false],
  ["our path on another host", "https://holded.monei.com/api/webhooks/holded/c1", false],
  ["a host that only ends like a quick tunnel", "https://trycloudflare.com.evil.example/api/webhooks/holded/c1", false],
  ["a value that is not a URL", "not a url", false],
])("deletes %s: %s", (_case, url, expected) => {
  expect(isE2eWebhook(url, appUrl)).toBe(expected);
});
