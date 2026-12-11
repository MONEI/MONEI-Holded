import { expect, it } from "vitest";
import { isE2eWebhook } from "../scripts/webhooks.ts";

// The e2e key may be pasted from an account with a live connection or other integrations.
it.each([
  ["an earlier run's quick tunnel", "https://old-run-fixture.trycloudflare.com/api/webhooks/holded/c1", true],
  ["another integration on the account", "https://hooks.zapier.com/hooks/catch/1/abc", false],
  ["another path on a quick tunnel", "https://other-fixture.trycloudflare.com/hooks/holded/c1", false],
  ["a deployed connector", "https://holded.monei.com/api/webhooks/holded/c1", false],
  ["a host that only ends like a quick tunnel", "https://trycloudflare.com.evil.example/api/webhooks/holded/c1", false],
  ["a value that is not a URL", "not a url", false],
])("treats %s (%s) as left by e2e: %s", (_case, url, expected) => {
  expect(isE2eWebhook(url)).toBe(expected);
});
