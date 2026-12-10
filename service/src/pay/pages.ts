import { randomBytes } from "node:crypto";
import type { PageLanguage } from "../language.ts";
import { payMessages, type PayPageKind } from "./messages.ts";

const styles = `
*, *::before, *::after { box-sizing: border-box; }
body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: #f3f3f3;
    color: #0a0a0a;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
}
.card {
    width: 100%;
    max-width: 440px;
    padding: 40px 32px 32px;
    background: #fff;
    border: 1px solid #e5e5e5;
    border-radius: 20px;
    box-shadow: 0 4px 12px rgba(10, 10, 10, .06);
    text-align: center;
}
h1 { margin: 0 0 16px; font-size: 22px; line-height: 1.3; font-weight: 600; }
p { margin: 0; color: #5e5e5e; }
form { margin: 0; }
.button {
    padding: 12px 32px;
    border-radius: 999px;
    background: #65427e;
    color: #fafafa;
    border: 0;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
}
.button:hover, .button:focus-visible { background: #74558b; }
.button:focus-visible { outline: 2px solid #65427e; outline-offset: 2px; }
`;

const pageStatus: Record<PayPageKind, number> = {
  pay: 200,
  nothingPending: 200,
  contactMerchant: 200,
  inProgress: 200,
  thanks: 200,
  invalid: 404,
  unavailable: 503,
};

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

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
  const nonce = randomBytes(18).toString("base64");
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
  return new Response(
    `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(content.title)}</title>
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(content.title)}</h1>
    ${content.body}
  </main>
</body>
</html>`,
    {
      status: pageStatus[page.kind],
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}
