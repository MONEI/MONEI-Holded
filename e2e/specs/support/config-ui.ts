import { expect, type Locator, type Page } from "@playwright/test";

/** Sets a key without a Playwright `fill`, which would record the value in the trace. */
async function enterSecret(input: Locator, value: string) {
  await input
    .evaluate((element: HTMLInputElement, secret) => {
      element.value = secret;
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }, value)
    .catch(() => {
      throw new Error("Could not enter an API key in the configuration form");
    });
}

function readKeys() {
  const { HOLDED_E2E_API_KEY: holdedKey, MONEI_TEST_API_KEY: moneiKey } = process.env;
  if (!holdedKey || !moneiKey) throw new Error("HOLDED_E2E_API_KEY and MONEI_TEST_API_KEY are required");
  return { holdedKey, moneiKey };
}

export async function connectWithApiKeys(page: Page, appUrl: string) {
  const { holdedKey, moneiKey } = readKeys();
  await page.goto(`${appUrl}/`);
  const panel = page.locator("section", { has: page.getByRole("heading", { name: "New connection" }) });
  await panel.getByRole("button", { name: "Use a MONEI API key instead" }).click();
  await enterSecret(panel.locator('input[name="holdedKey"]'), holdedKey);
  await enterSecret(panel.locator('input[name="moneiKey"]'), moneiKey);
  await panel.getByRole("button", { name: "Connect with an API key" }).click();
  await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("alert")).toHaveCount(0);
}

/** Reloads the config page until Holded's approve webhook has added the invoice, then returns its pay link. */
export async function findPayUrl(page: Page, documentNumber: string) {
  const row = page.getByRole("listitem").filter({ hasText: documentNumber });
  await expect
    .poll(
      async () => {
        await page.reload();
        await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible();
        return row.count();
      },
      { timeout: 90_000, intervals: [2_000, 5_000] },
    )
    .toBe(1);
  const href = await row.getByRole("link", { name: "Pay link" }).getAttribute("href");
  if (!href) throw new Error("The invoice row has no pay link");
  return href;
}

export async function disconnect(page: Page, appUrl: string) {
  await page.goto(`${appUrl}/`);
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 30_000 });
}
