import { expect, test, type Page } from "@playwright/test";
import { readHoldedCallCount } from "../scripts/holded.ts";
import { readSeed } from "../scripts/seed.ts";
import { connectWithApiKeys, disconnect, disconnectQuietly, enterSecret, fetchAppJson, readKeys } from "./support/config-ui.ts";
import { listWebhookUrls } from "./support/holded.ts";

// Request bodies in a trace would hold the keys.
test.use({ trace: "off", video: "off", screenshot: "only-on-failure", actionTimeout: 20_000, locale: "en-US" });

test.afterEach(async ({ context }) => disconnectQuietly(context, (await readSeed()).appUrl));
test.afterAll(() => console.log(`Holded calls by the specs so far: ${readHoldedCallCount()}`));

async function expectBroker(page: Page, appUrl: string) {
  await expect(page.getByRole("status")).toHaveText("Connect broker reached", { timeout: 30_000 });
  const url = new URL(page.url());
  expect(url.origin).toBe("https://connect-broker.test");
  expect(url.searchParams.get("client_id")).toBe("holded");
  expect(url.searchParams.get("redirect_uri")).toBe(`${appUrl}/api/connect/callback`);
}

test("a merchant connects, signs in again with the Holded key, reaches Connect with MONEI and disconnects", async ({
  context,
  page,
}) => {
  test.setTimeout(180_000);
  const { appUrl } = await readSeed();
  await context.route("https://connect-broker.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: '<p role="status">Connect broker reached</p>' }),
  );

  await test.step("Connect with MONEI reaches the broker with the holded client", async () => {
    await page.goto(`${appUrl}/`);
    const panel = page.locator("section", { has: page.getByRole("heading", { name: "New connection" }) });
    await enterSecret(panel.locator('input[name="holdedKey"]'), readKeys().holdedKey);
    await panel.getByRole("radio", { name: "Test", exact: true }).check();
    await panel.getByRole("button", { name: "Connect with MONEI", exact: true }).click();
    await expectBroker(page, appUrl);
  });

  await test.step("Connect with the Holded key and the MONEI test key", () => connectWithApiKeys(page, appUrl));
  const { connectionId } = await fetchAppJson<{ connectionId: string }>(page, "/api/connection");

  await test.step("Holded has the connector's webhook", async () => {
    const webhooks = await listWebhookUrls(appUrl);
    expect(webhooks).toEqual([
      expect.objectContaining({
        url: `${appUrl}/api/webhooks/holded/${connectionId}`,
        enabled: true,
        events: expect.arrayContaining(["invoice.approve", "invoice.create", "invoice.update", "invoice.delete"]),
      }),
    ]);
  });

  await test.step("Sign out, then sign in with the Holded key", async () => {
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    const panel = page.locator("section", { has: page.getByRole("heading", { name: "Sign in" }) });
    await enterSecret(panel.locator('input[name="key"]'), readKeys().holdedKey);
    await panel.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible({ timeout: 30_000 });
    expect((await fetchAppJson<{ connectionId: string }>(page, "/api/connection")).connectionId).toBe(connectionId);
  });

  await test.step("Reconnect with MONEI reaches the broker", async () => {
    await page.getByRole("button", { name: "Reconnect with MONEI", exact: true }).click();
    await expectBroker(page, appUrl);
  });

  await test.step("Disconnect removes the webhook", async () => {
    await disconnect(page, appUrl);
    expect(await listWebhookUrls(appUrl)).toEqual([]);
  });
});
