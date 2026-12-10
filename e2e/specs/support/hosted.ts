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
