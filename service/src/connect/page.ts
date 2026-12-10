import { randomBytes } from "node:crypto";

const titles = {
  connected: "MONEI is connected",
  failed: "MONEI could not complete this connection",
  refused: "This Connect link does not work",
};

export type ConnectPageState = keyof typeof titles;

const styles = `
:root { --primary: #65427e; --foreground: #0a0a0a; --muted: #5e5e5e; --background: #f3f3f3; --line: #e5e5e5; }
* { box-sizing: border-box; }
body {
  margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px;
  background: var(--background); color: var(--foreground);
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
}
.card { width: 100%; max-width: 440px; padding: 32px; background: #fff; border: 1px solid var(--line); border-radius: 20px; text-align: center; }
h1 { margin: 0 0 16px; font-size: 22px; line-height: 1.3; font-weight: 600; }
p { margin: 0 0 12px; }
.button { display: inline-block; margin-top: 12px; padding: 12px 24px; border-radius: 999px; background: var(--primary); color: #fafafa; font-weight: 600; text-decoration: none; }
`;

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * The page the broker redirects back to. It links to the config page instead of redirecting:
 * a self-hosted service is on another site than the broker, so a redirect would arrive without
 * the new SameSite=Strict session cookie.
 */
export function renderConnectPage({
  state,
  messages,
  status,
  publicBaseUrl,
}: {
  state: ConnectPageState;
  messages: string[];
  status: number;
  publicBaseUrl: string;
}) {
  const nonce = randomBytes(18).toString("base64");
  const title = titles[state];
  const paragraphs = messages.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${title} · MONEI for Holded</title>
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  <main class="card" data-state="${state}">
    <h1>${title}</h1>
    <div role="status">${paragraphs}</div>
    <a class="button" href="${escapeHtml(`${publicBaseUrl}/`)}">Back to MONEI for Holded</a>
  </main>
</body>
</html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}
