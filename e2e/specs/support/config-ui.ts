import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";

/** Sets a key without a Playwright `fill`, which would record the value in the trace. */
export async function enterSecret(input: Locator, value: string) {
  await input
    .evaluate((element: HTMLInputElement, secret) => {
      element.value = secret;
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }, value)
    .catch(() => {
      throw new Error("Could not enter an API key in the configuration form");
    });
}

export function readKeys() {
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

type Listing = {
  invoices: { invoiceId: string; documentNumber: string; payUrl: string; booking?: { state: string } }[];
};

/** Reads an app API route from a page on the app origin; the session cookie goes with it. */
export async function fetchAppJson<T>(page: Page, path: string): Promise<T> {
  const result = await page.evaluate(async (url) => {
    const response = await fetch(url);
    return { status: response.status, body: response.ok ? await response.json() : undefined };
  }, path);
  if (result.status !== 200) throw new Error(`The app answered ${result.status} to GET ${path}`);
  return result.body as T;
}

/**
 * Polls the invoice list until Holded's approve webhook has added the invoice, then checks that the
 * config page lists it. The list route makes no Holded call; a page load reads the treasuries (one call).
 */
export async function findPayUrl(page: Page, documentNumber: string) {
  let payUrl: string | undefined;
  await expect
    .poll(
      async () => {
        const { invoices } = await fetchAppJson<Listing>(page, "/api/invoices");
        payUrl = invoices.find((invoice) => invoice.documentNumber === documentNumber)?.payUrl;
        return Boolean(payUrl);
      },
      { timeout: 90_000, intervals: [2_000, 3_000] },
    )
    .toBe(true);
  await page.reload();
  const row = page.getByRole("listitem").filter({ hasText: documentNumber });
  await expect(row).toHaveCount(1);
  const href = await row.getByRole("link", { name: "Pay link" }).getAttribute("href");
  if (href !== payUrl) throw new Error("The invoice row shows another pay link than the invoice list");
  return href;
}

/**
 * Waits until the app has recorded the invoice's current payment in Holded, without a Holded call.
 * Reads from its own page: the pay pages' CSP blocks `fetch`.
 */
export async function waitForBooked(context: BrowserContext, appUrl: string, invoiceId: string) {
  const page = await openAppOrigin(context, appUrl);
  try {
    await expect
      .poll(
        async () => {
          const { invoices } = await fetchAppJson<Listing>(page, "/api/invoices");
          return invoices.find((invoice) => invoice.invoiceId === invoiceId)?.booking?.state;
        },
        { timeout: 120_000, intervals: [2_000, 3_000] },
      )
      .toBe("booked");
  } finally {
    await page.close();
  }
}

/** Opens a blank page on the app origin (an API 404, no Holded call) for `fetchAppJson`. */
export async function openAppOrigin(context: BrowserContext, appUrl: string) {
  const page = await context.newPage();
  await page.goto(`${appUrl}/api/`);
  return page;
}

/**
 * Disconnects whatever connection the context is signed in to. A MONEI account has one active
 * connection, so a spec that fails before its own disconnect would make every later connect fail.
 */
export async function disconnectQuietly(context: BrowserContext, appUrl: string) {
  const page = await openAppOrigin(context, appUrl);
  try {
    const status = await page.evaluate(async () => (await fetch("/api/connection", { method: "DELETE" })).status);
    if (status !== 204 && status !== 401) throw new Error(`The app answered ${status} to the disconnect`);
  } finally {
    await page.close();
  }
}

export async function disconnect(page: Page, appUrl: string) {
  await page.goto(`${appUrl}/`);
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 30_000 });
}
