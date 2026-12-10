import type { Page } from "@playwright/test";

/** A MONEI test card that asks for a 3D Secure challenge. */
export const successfulCard = "4444444444444406";

export async function fillCard(page: Page, number: string) {
  const card = page.frameLocator('iframe[title="monei_card_input"]');
  await card.getByRole("textbox", { name: "Card number" }).fill(number);
  await card.getByRole("textbox", { name: /expiry date/i }).fill("1234");
  await card.getByRole("textbox", { name: "CVC" }).fill("123");
}

/** Pays on the MONEI hosted page (English) and answers the test 3D Secure challenge. */
export async function payOnHostedPage(page: Page, number: string, { approve }: { approve: boolean }) {
  await fillCard(page, number);
  await page.getByPlaceholder("Name on Card").fill("Test Buyer");
  await page.getByRole("button", { name: /^pay\b/i }).click();
  await page
    .getByRole("button", { name: approve ? "Complete" : "Fail", exact: true })
    .click({ timeout: 30_000 });
}

/** Reads the MONEI payment id from the hosted page URL (`/payments/<id>`). */
export function readPaymentId(page: Page) {
  const [, segment, id] = new URL(page.url()).pathname.split("/");
  if (segment !== "payments" || !id) throw new Error("The page is not a MONEI hosted payment page");
  return id;
}

/** Reads a test payment's status. SDK errors can carry the key, so only the status code leaves here. */
export async function readMoneiStatus(paymentId: string) {
  const apiKey = process.env.MONEI_TEST_API_KEY;
  if (!apiKey) throw new Error("MONEI_TEST_API_KEY is required");
  const { Monei } = await import("@monei-js/node-sdk");
  try {
    const payment = await new Monei(apiKey, { userAgent: "MONEI/Holded/e2e", timeout: 10_000 }).payments.get(paymentId);
    return payment.status;
  } catch {
    throw new Error("MONEI did not return the payment");
  }
}

/** Presses the app's pay button and waits for the MONEI hosted page. */
export async function pressPay(page: Page, name: string) {
  const origin = new URL(page.url()).origin;
  await Promise.all([
    page.waitForURL((url) => url.origin !== origin, { waitUntil: "commit", timeout: 30_000 }),
    page.getByRole("button", { name, exact: true }).click(),
  ]);
  return readPaymentId(page);
}
