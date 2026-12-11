import { escapeHtml, renderHtmlPage } from "../http/page.ts";
import type { PageLanguage } from "../language.ts";
import { payMessages, type PayPageKind } from "./messages.ts";

const pageStatus: Record<PayPageKind, number> = {
  pay: 200,
  nothingPending: 200,
  contactMerchant: 200,
  inProgress: 200,
  thanks: 200,
  invalid: 404,
  unavailable: 503,
};

/**
 * A buyer page. `pay` needs the invoice number and the form target. The form POST answers with a
 * redirect to the MONEI payment page, which is on MONEI's host or a merchant's custom domain, and
 * browsers apply `form-action` to that redirect too: so any HTTPS target.
 */
export function renderPayPage(
  language: PageLanguage,
  page: { kind: Exclude<PayPageKind, "pay"> } | { kind: "pay"; documentNumber: string; formAction: string },
) {
  const messages = payMessages[language];
  const content =
    page.kind === "pay"
      ? {
          title: messages.describeInvoice(page.documentNumber),
          body: `<form method="post" action="${escapeHtml(page.formAction)}"><button class="button" type="submit">${escapeHtml(messages.payButton)}</button></form>`,
        }
      : {
          title: messages.pages[page.kind].title,
          body: `<p>${escapeHtml(messages.pages[page.kind].message)}</p>`,
        };
  return renderHtmlPage({
    lang: language,
    title: content.title,
    body: `<main class="card">
    <h1>${escapeHtml(content.title)}</h1>
    ${content.body}
  </main>`,
    status: pageStatus[page.kind],
    formAction: "'self' https:",
  });
}
