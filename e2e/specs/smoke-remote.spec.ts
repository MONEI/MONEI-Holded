import { expect, test } from "@playwright/test";
import { readSeed } from "../scripts/seed.ts";
import { connectWithApiKeys, disconnect, disconnectQuietly, findPayUrl, waitForBooked } from "./support/config-ui.ts";
import { createApprovedInvoice, readInvoice } from "./support/holded.ts";
import { payOnHostedPage, successfulCard } from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000, locale: "en-US" });

// A failed run must not leave its webhook on the shared Holded account: the purge skips non-tunnel hosts.
test.afterEach(async ({ context }) => disconnectQuietly(context, (await readSeed()).appUrl));

test("the deployed app links an approved invoice and records its card payment in Holded", async ({ context, page }) => {
  test.setTimeout(300_000);
  const { appUrl } = await readSeed();

  await test.step("Connect with the Holded key and the MONEI test key", () => connectWithApiKeys(page, appUrl));
  const invoice = await test.step("Approve a 121.00 invoice in Holded", () =>
    createApprovedInvoice({ price: 121, language: "en" }),
  );
  const payUrl = await test.step("The approve webhook gives it a pay link", () =>
    findPayUrl(page, invoice.documentNumber),
  );

  await test.step("Pay it by card on the MONEI page", async () => {
    await page.goto(payUrl);
    const payOrigin = new URL(payUrl).origin;
    await Promise.all([
      page.waitForURL((url) => url.origin !== payOrigin, { waitUntil: "commit", timeout: 30_000 }),
      page.getByRole("button", { name: "Pay", exact: true }).click(),
    ]);
    await payOnHostedPage(page, successfulCard, { approve: true });
    await expect(page.getByRole("heading", { name: "Thank you" })).toBeVisible({ timeout: 60_000 });
  });

  await test.step("Holded records one 121.00 collection", async () => {
    // The app's own list costs no Holded call; Holded is read once.
    await waitForBooked(context, appUrl, invoice.invoiceId);
    const { status, payments } = await readInvoice(invoice.invoiceId);
    expect({ status, payments }).toEqual({ status: "completed", payments: ["121.00"] });
    console.log(`Holded recorded the card payment of ${invoice.documentNumber}.`);
  });

  await test.step("Disconnect", () => disconnect(page, appUrl));
});
