import { expect, test } from "@playwright/test";
import { readHoldedCallCount } from "../scripts/holded.ts";
import { readSeed } from "../scripts/seed.ts";
import {
  connectWithApiKeys,
  disconnect,
  disconnectQuietly,
  findPayUrl,
  waitForBooked,
} from "./support/config-ui.ts";
import { createApprovedInvoice, readInvoice, recordHoldedPayment } from "./support/holded.ts";
import { payOnHostedPage, pressPay, readMoneiStatus, successfulCard } from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "only-on-failure", actionTimeout: 20_000, locale: "en-US" });

test.afterEach(async ({ context }) => disconnectQuietly(context, (await readSeed()).appUrl));
test.afterAll(() => console.log(`Holded calls by the specs so far: ${readHoldedCallCount()}`));

test("a partial payment in Holded cancels the open payment and the callback alone books the rest", async ({
  context,
  page,
}) => {
  test.setTimeout(300_000);
  const { appUrl } = await readSeed();
  await connectWithApiKeys(page, appUrl);
  const invoice = await createApprovedInvoice({ price: 121, language: "en" });
  const payUrl = await findPayUrl(page, invoice.documentNumber);

  const paymentA = await test.step("Pressing Pay opens payment A", async () => {
    await page.goto(payUrl);
    return pressPay(page, "Pay");
  });

  await test.step("A 21.00 payment recorded in Holded cancels payment A", async () => {
    await recordHoldedPayment(invoice.invoiceId, "21.00");
    await expect
      // Holded redelivered a failed webhook after 66 s in Task 1.
      .poll(() => readMoneiStatus(paymentA), { timeout: 120_000, intervals: [2_000, 3_000] })
      .toBe("CANCELED");
  });

  await test.step("Pay again opens a payment of 100.00", async () => {
    await page.goto(payUrl);
    expect(await pressPay(page, "Pay")).not.toBe(paymentA);
    await expect(page.getByRole("button", { name: "Pay €100.00" })).toBeVisible({ timeout: 30_000 });
  });

  await test.step("The buyer never returns; the MONEI callback books the payment", async () => {
    let isReturnBlocked = false;
    await page.route(
      (url) => url.origin === appUrl && url.pathname.startsWith("/api/pay/"),
      async (route) => {
        isReturnBlocked = true;
        await route.abort();
      },
    );
    await payOnHostedPage(page, successfulCard, { approve: true });
    await expect.poll(() => isReturnBlocked, { timeout: 30_000 }).toBe(true);

    await waitForBooked(context, appUrl, invoice.invoiceId);
    const { status, payments } = await readInvoice(invoice.invoiceId);
    expect({ status, payments: payments.toSorted() }).toEqual({ status: "completed", payments: ["100.00", "21.00"] });
  });

  await disconnect(page, appUrl);
});
