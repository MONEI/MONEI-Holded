import { createHash, randomUUID } from "node:crypto";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  holded,
  mockAllowed,
  mockProbes,
  mockWebhookList,
  publicBaseUrl,
  readFixture,
  useApiServer,
} from "./apiServer.ts";

const { table, call, seedConnection, buildCookie, connections, secrets, sessions } = useApiServer();

const broker = "https://oauth.monei.com";
const redirectUri = `${publicBaseUrl}/api/connect/callback`;
const code = "broker-authorization-code";
const liveKey = "mk" + "_fixture_live_5678";
const testKey = "mk" + "_fixture_test_1234";
const alreadyConnected = "This MONEI account is already connected. Sign in instead.";
const unusedKeyHint =
  "MONEI created a &quot;Holded&quot; API key that this connection does not use. Revoke it in MONEI (Settings → API Access).";
const possibleKeyHint =
  "MONEI can have created one more &quot;Holded&quot; API key today that nothing uses. Revoke it in MONEI (Settings → API Access) only if you can tell it from the keys that your connections use.";
const oldKeyHint = "Revoke the previous &quot;Holded&quot; API key in MONEI (Settings → API Access).";

function offerKey(apiKey: string, accountId: string) {
  return { apiKey, accountId, signingSecret: "mk" + "sec_fixture" };
}

afterEach(() => {
  vi.useRealTimers();
});

function readNonceCookieName(state: string) {
  return `__Host-holded-connect-${state}`;
}

async function readStart(response: Response) {
  expect(response.status).toBe(200);
  const setCookie = response.headers.getSetCookie()[0] ?? "";
  const { url } = (await response.json()) as { url: string };
  const brokerUrl = new URL(url);
  const state = brokerUrl.searchParams.get("state") ?? "";
  return { brokerUrl, state, setCookie, cookie: setCookie.split(";")[0] ?? "" };
}

/** A new connection's start; the Holded key passes the checks. */
async function start(holdedKey = `holded-${randomUUID()}`, mode: "live" | "test" = "live") {
  const scope = holded(holdedKey);
  mockProbes(scope);
  mockWebhookList(scope, []);
  return { holdedKey, ...(await readStart(await call("POST", "/api/connect/start", { body: { holdedKey, mode } }))) };
}

function callback(state: string, cookie?: string, query: Record<string, string> = { code }) {
  return call("GET", `/api/connect/callback?${new URLSearchParams({ state, ...query })}`, {
    cookie,
    origin: undefined,
  });
}

function mockExchange(offer: object, onForm?: (form: Record<string, string>) => void) {
  return nock(broker)
    .post("/integrations/token", (body) => {
      onForm?.(Object.fromEntries(new URLSearchParams(body)));
      return true;
    })
    .reply(200, offer);
}

/** The webhook step of a new connection: no webhook yet, then the create. */
function mockWebhookSetup(holdedKey: string) {
  const scope = holded(holdedKey);
  mockWebhookList(scope, []);
  return scope
    .post("/api/v2/webhooks")
    .reply(201, { ...readFixture("webhook-create.json").body, id: "6b1b000000000000000000c1", secret: "whsec_created_in_test" });
}

describe("new connection", () => {
  it("starts Connect, then saves only the chosen mode's key and signs the merchant in", async () => {
    const liveAccount = `acct-${randomUUID()}`;
    const testAccount = `acct-${randomUUID()}`;
    const attempt = await start(undefined, "live");
    expect(attempt.setCookie).toMatch(
      new RegExp(`^${readNonceCookieName(attempt.state)}=[\\w-]{43}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`),
    );
    expect(attempt.brokerUrl.origin + attempt.brokerUrl.pathname).toBe(`${broker}/integrations/authorize`);
    expect(attempt.brokerUrl.searchParams.get("client_id")).toBe("holded");
    expect(attempt.brokerUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
    // Else MONEI makes a key for each mode, and nothing uses the other one.
    expect(attempt.brokerUrl.searchParams.get("mode")).toBe("live");
    let form: Record<string, string> = {};
    const exchange = mockExchange(
      { live: offerKey(liveKey, liveAccount), test: offerKey(testKey, testAccount) },
      (sent) => (form = sent),
    );
    const webhook = mockWebhookSetup(attempt.holdedKey);

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(200);
    expect(exchange.isDone() && webhook.isDone()).toBe(true);
    expect(form).toMatchObject({ client_id: "holded", redirect_uri: redirectUri, code });
    expect(createHash("sha256").update(form.code_verifier ?? "").digest("base64url")).toBe(
      attempt.brokerUrl.searchParams.get("code_challenge"),
    );
    const html = await response.text();
    expect(html).toContain("Connected in live mode.");
    expect(html).toContain(unusedKeyHint);
    const [cleared, session] = response.headers.getSetCookie();
    expect(cleared).toBe(`${readNonceCookieName(attempt.state)}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    const connection = await connections.getByAccount(liveAccount);
    expect(connection).toMatchObject({ mode: "live", webhookId: "6b1b000000000000000000c1", health: { webhook: "ok" } });
    expect(await secrets.decrypt(connection?.moneiKey ?? "")).toBe(liveKey);
    expect(await secrets.decrypt(connection?.holdedKey ?? "")).toBe(attempt.holdedKey);
    expect(await connections.getByAccount(testAccount)).toBeUndefined();

    mockAllowed(liveAccount, true);
    const read = await call("GET", "/api/connection", { cookie: session?.split(";")[0] });
    expect(read.status).toBe(200);
  });

  it("refuses a Holded key that fails the checks and gives no broker URL or nonce", async () => {
    const holdedKey = "holded-narrow-key";
    mockProbes(holded(holdedKey), { probe: "payment", fixture: "error-missing-write-scope.json" });

    const response = await call("POST", "/api/connect/start", { body: { holdedKey, mode: "live" } });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "The Holded API key needs the sales:invoices.write permission." });
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("finishes two open states, each callback clearing only its own cookie", async () => {
    const first = await start();
    const second = await start();
    // The browser sends both nonce cookies to every callback.
    const cookie = `${first.cookie}; ${second.cookie}`;

    for (const attempt of [first, second]) {
      const accountId = `acct-${randomUUID()}`;
      mockExchange({ live: offerKey(liveKey, accountId) });
      mockWebhookSetup(attempt.holdedKey);
      const other = attempt === first ? second : first;

      const response = await callback(attempt.state, cookie);

      expect(response.status).toBe(200);
      // Else the merchant revokes the key that the new connection uses.
      expect(await response.text()).not.toContain(unusedKeyHint);
      const setCookies = response.headers.getSetCookie();
      expect(setCookies[0]).toMatch(new RegExp(`^${readNonceCookieName(attempt.state)}=; `));
      expect(setCookies.some((value) => value.startsWith(readNonceCookieName(other.state)))).toBe(false);
      expect(await connections.getByAccount(accountId)).toMatchObject({ mode: "live" });
    }
  });

  it("refuses a callback without this attempt's nonce cookie and keeps the state for the browser that started it", async () => {
    const attempt = await start();
    const other = await start();
    const otherNonce = other.cookie.slice(other.cookie.indexOf("=") + 1);
    const exchange = mockExchange({ live: offerKey(liveKey, `acct-${randomUUID()}`) });

    // The state link opened in another browser, and a cookie holding another attempt's nonce.
    expect((await callback(attempt.state)).status).toBe(403);
    expect((await callback(attempt.state, `${readNonceCookieName(attempt.state)}=${otherNonce}`)).status).toBe(403);
    expect(exchange.isDone()).toBe(false);

    mockWebhookSetup(attempt.holdedKey);
    expect((await callback(attempt.state, attempt.cookie)).status).toBe(200);
  });

  it("refuses an expired state even if DynamoDB still has its row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const attempt = await start();
    const exchange = mockExchange({ live: offerKey(liveKey, `acct-${randomUUID()}`) });
    vi.setSystemTime(Date.now() + 601_000);

    expect((await callback(attempt.state, attempt.cookie)).status).toBe(403);
    expect(exchange.isDone()).toBe(false);
  });

  // A second callback of the same state (a reused link) is refused the same way.
  it("exchanges the code only once when two callbacks arrive concurrently", async () => {
    const attempt = await start();
    mockExchange({ live: offerKey(liveKey, `acct-${randomUUID()}`) });
    mockWebhookSetup(attempt.holdedKey);

    const responses = await Promise.all([callback(attempt.state, attempt.cookie), callback(attempt.state, attempt.cookie)]);

    // A second exchange would find no broker reply and answer 502.
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 403]);
  });

  it("shows the broker's access_denied and clears the nonce cookie", async () => {
    const attempt = await start();

    const response = await callback(attempt.state, attempt.cookie, { error: "access_denied" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Access was denied. Start Connect again to retry.");
    expect(response.headers.getSetCookie()).toEqual([
      `${readNonceCookieName(attempt.state)}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    ]);
  });

  it("explains an authorization code the broker refuses", async () => {
    const attempt = await start();
    nock(broker).post("/integrations/token").reply(400, { error: "invalid_grant" });

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("The MONEI authorization code expired or was already used.");
    // MONEI refuses the code before it makes a key.
    expect(html).not.toContain(possibleKeyHint);
  });

  // A slow key create is a 503 too: without the text, each retry can leave one more key that nobody knows of.
  it("says that MONEI can have created a key when the exchange is temporarily unavailable", async () => {
    const attempt = await start();
    nock(broker).post("/integrations/token").reply(503, { error: "temporarily_unavailable" });

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(502);
    expect(await response.text()).toContain(possibleKeyHint);
  });

  it("shows the live refusal, saves nothing and asks to revoke the unused test key", async () => {
    const testAccount = `acct-${randomUUID()}`;
    const attempt = await start(undefined, "live");
    mockExchange({ test: offerKey(testKey, testAccount), errors: { live: "not_approved" } });

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("Live: Live keys are available after MONEI approves your account.");
    expect(html).toContain(unusedKeyHint);
    expect(await connections.getByAccount(testAccount)).toBeUndefined();
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  // A new Connect fails the same way each time, so the page must say what to do first.
  it.each([
    [
      "cap",
      "live",
      "Live: This MONEI account has too many API keys. In MONEI (Settings → API Access), revoke only keys that you are sure nothing uses, then start Connect again. The connector can use the key of a disconnected connection for up to 90 days.",
    ],
    ["blocked", "test", "Test: This MONEI account is blocked. Contact MONEI support."],
  ] as const)("says why MONEI makes no key for the refusal %s", async (refusal, mode, message) => {
    const attempt = await start(undefined, mode);
    mockExchange({ errors: { [mode]: refusal } });

    const response = await callback(attempt.state, attempt.cookie);

    expect(await response.text()).toContain(message);
  });

  it("never shows an unknown broker code, and asks to revoke nothing when no key was made", async () => {
    const attempt = await start(undefined, "live");
    mockExchange({ errors: { live: "future_refusal", test: "no_test_account" } });

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("Live: MONEI could not complete the connection. Start Connect again.");
    expect(html).not.toContain("future_refusal");
    expect(html).not.toContain("Revoke");
  });

  it("refuses an already connected MONEI account, creates no webhook and asks to revoke the new key", async () => {
    const { moneiAccountId } = await seedConnection({ mode: "live" });
    const attempt = await start(undefined, "live");
    mockExchange({ live: offerKey(liveKey, moneiAccountId) });
    const webhook = mockWebhookSetup(attempt.holdedKey);

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain(alreadyConnected);
    expect(html).toContain(unusedKeyHint);
    expect(webhook.isDone()).toBe(false);
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  // 20 active MONEI keys block every Connect plugin: each failure after a key may exist tells the merchant.
  it("says that MONEI can have created a key when the broker does not answer in 20 s", async () => {
    const attempt = await start();
    // Fake timers run with the clock, so the table and HTTP calls keep their timers.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    nock(broker)
      .post("/integrations/token")
      .reply(200, () => {
        vi.advanceTimersByTime(20_000);
        return { live: offerKey(liveKey, `acct-${randomUUID()}`) };
      });

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(504);
    expect(await response.text()).toContain(possibleKeyHint);
  });

  it("asks to revoke the new key when the connection cannot be saved", async () => {
    const accountId = `acct-${randomUUID()}`;
    const attempt = await start();
    mockExchange({ live: offerKey(liveKey, accountId) });
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    vi.spyOn(client, "send").mockImplementation(((command: unknown) =>
      command instanceof TransactWriteCommand ? Promise.reject(new Error("Table unavailable")) : send(command)) as typeof client.send);

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(500);
    expect(await response.text()).toContain(unusedKeyHint);
    expect(await connections.getByAccount(accountId)).toBeUndefined();
  });

  // The request has 25 s; a webhook step started with less than 6 s left is skipped.
  it.each([
    ["18.5 s leaves 6.5 s: the webhook is created", 18_500, true],
    ["19.5 s leaves 5.5 s: the connection is saved without a webhook", 19_500, false],
  ])("after an exchange of %s", async (_case, exchangeMs, isWebhookCreated) => {
    const accountId = `acct-${randomUUID()}`;
    const attempt = await start();
    vi.useFakeTimers({ toFake: ["performance"] });
    nock(broker)
      .post("/integrations/token")
      .reply(200, () => {
        vi.advanceTimersByTime(exchangeMs);
        return { live: offerKey(liveKey, accountId) };
      });
    const webhook = mockWebhookSetup(attempt.holdedKey);

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(200);
    expect(webhook.isDone()).toBe(isWebhookCreated);
    expect((await response.text()).includes("Press &quot;Recreate webhook&quot; on the connection page.")).toBe(
      !isWebhookCreated,
    );
    expect(await connections.getByAccount(accountId)).toMatchObject({
      health: { webhook: isWebhookCreated ? "ok" : "missing" },
    });
    expect(response.headers.getSetCookie()[1]).toMatch(/^__Host-holded-session=/);
  });
});

describe("Reconnect", () => {
  it("refuses a Reconnect start without a session", async () => {
    const response = await call("POST", "/api/connect/start", { body: {} });

    expect(response.status).toBe(401);
  });

  async function startReconnect() {
    const seeded = await seedConnection({ mode: "test" });
    const attempt = await readStart(
      await call("POST", "/api/connect/start", { body: {}, cookie: await buildCookie(seeded.connectionId) }),
    );
    return { ...seeded, ...attempt };
  }

  it("replaces the key of the state's connection with only the nonce cookie, and signs in", async () => {
    const attempt = await startReconnect();
    expect(attempt.brokerUrl.searchParams.get("mode")).toBe("test");
    mockExchange({ test: offerKey(testKey, attempt.moneiAccountId) });

    // The broker's redirect carries no SameSite=Strict session cookie.
    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("The MONEI API key was replaced.");
    expect(html).toContain(oldKeyHint);
    // Else the merchant revokes the key that the connection uses.
    expect(html).not.toContain(unusedKeyHint);
    const stored = await connections.get(attempt.connectionId);
    expect(await secrets.decrypt(stored?.moneiKey ?? "")).toBe(testKey);
    const session = response.headers.getSetCookie()[1] ?? null;
    expect(await sessions.readSessionCookie(session)).toBe(attempt.connectionId);
  });

  it.each([
    ["an offer for another MONEI account", { test: "other" }, false, 409],
    ["a connection disconnected meanwhile", { test: "same" }, true, 409],
    ["an offer only for the other mode", { live: "same" }, false, 502],
  ] as const)("keeps the stored key on %s", async (_case, offered, isDisconnected, status) => {
    const attempt = await startReconnect();
    const accountId = Object.values(offered)[0] === "same" ? attempt.moneiAccountId : `acct-${randomUUID()}`;
    const mode = "test" in offered ? "test" : "live";
    mockExchange({ [mode]: offerKey(mode === "test" ? testKey : liveKey, accountId) });
    if (isDisconnected) await connections.disconnect(attempt.connectionId);

    const response = await callback(attempt.state, attempt.cookie);

    expect(response.status).toBe(status);
    expect(await response.text()).toContain(unusedKeyHint);
    const stored = await connections.get(attempt.connectionId);
    expect(await secrets.decrypt(stored?.moneiKey ?? "")).toBe("pk_test_seeded_key");
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });
});
