import { expect, test } from "@playwright/test";
import { readHoldedCallCount } from "../scripts/holded.ts";
import { readSeed } from "../scripts/seed.ts";
import { connectWithApiKeys, disconnect, disconnectQuietly, findPayUrl, waitForBooked } from "./support/config-ui.ts";
import { createApprovedInvoice, readInvoice } from "./support/holded.ts";
import { payOnHostedPage, pressPay, successfulCard } from "./support/hosted.ts";

// The browser asks for Spanish, so English pages prove that the invoice language wins.
test.use({ trace: "off", video: "off", screenshot: "only-on-failure", actionTimeout: 20_000, locale: "es-ES" });

test.afterEach(async ({ context }) => disconnectQuietly(context, (await readSeed()).appUrl));
test.afterAll(() => console.log(`Holded calls by the specs so far: ${readHoldedCallCount()}`));

test("a buyer pays an English invoice by card after a declined attempt", async ({ context, page }) => {
  test.setTimeout(300_000);
  const { appUrl } = await readSeed();
  await connectWithApiKeys(page, appUrl);
  const invoice = await createApprovedInvoice({ price: 121, language: "en" });
  const payUrl = await test.step("The invoice is listed with its pay link", () =>
    findPayUrl(page, invoice.documentNumber),
  );

  await test.step("Copy link puts the pay link on the clipboard", async () => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: appUrl });
    const row = page.getByRole("listitem").filter({ hasText: invoice.documentNumber });
    await row.getByRole("button", { name: "Copy link" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Pay link copied." })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(payUrl);
  });

  const firstPaymentId = await test.step("The first page follows the browser, before any Holded read", async () => {
    await page.goto(payUrl);
    await expect(page.getByRole("heading", { name: `Factura ${invoice.documentNumber}` })).toBeVisible();
    return pressPay(page, "Pagar");
  });

  await test.step("After the invoice read the page is English and reuses the payment", async () => {
    await page.goto(payUrl);
    await expect(page.getByRole("heading", { name: `Invoice ${invoice.documentNumber}` })).toBeVisible();
    expect(await pressPay(page, "Pay")).toBe(firstPaymentId);
    await expect(page.getByRole("button", { name: "Pay €121.00" })).toBeVisible({ timeout: 30_000 });
  });

  await test.step("A declined card returns the buyer to the pay page", async () => {
    await payOnHostedPage(page, successfulCard, { approve: false });
    await page.waitForURL((url) => url.href.startsWith(payUrl), { timeout: 60_000 });
    await expect(page.getByRole("heading", { name: `Invoice ${invoice.documentNumber}` })).toBeVisible();
  });

  await test.step("A second payment succeeds and the buyer sees Thank you", async () => {
    expect(await pressPay(page, "Pay")).not.toBe(firstPaymentId);
    await payOnHostedPage(page, successfulCard, { approve: true });
    await expect(page.getByRole("heading", { name: "Thank you" })).toBeVisible({ timeout: 60_000 });
  });

  await test.step("Holded shows one 121.00 collection and the invoice completed", async () => {
    await waitForBooked(context, appUrl, invoice.invoiceId);
    const { status, payments } = await readInvoice(invoice.invoiceId);
    expect({ status, payments }).toEqual({ status: "completed", payments: ["121.00"] });
  });

  await test.step("The link now shows nothing to pay", async () => {
    await page.goto(payUrl);
    await page.getByRole("button", { name: "Pay", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Nothing to pay" })).toBeVisible({ timeout: 30_000 });
  });

  await disconnect(page, appUrl);
});
