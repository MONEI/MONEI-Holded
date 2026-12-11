import { escapeHtml, renderHtmlPage } from "../http/page.ts";

const titles = {
  connected: "MONEI is connected",
  failed: "MONEI could not complete this connection",
  refused: "This Connect link does not work",
};

export type ConnectPageState = keyof typeof titles;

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
  const title = titles[state];
  const paragraphs = messages.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  return renderHtmlPage({
    lang: "en",
    title: `${title} · MONEI for Holded`,
    body: `<main class="card" data-state="${state}">
    <h1>${escapeHtml(title)}</h1>
    <div role="status">${paragraphs}</div>
    <a class="button" href="${escapeHtml(`${publicBaseUrl}/`)}">Back to MONEI for Holded</a>
  </main>`,
    status,
    formAction: "'none'",
  });
}
