# MONEI x Holded connector 1.0 (rewrite on the saleor-monei template)

Trello: https://trello.com/c/KX6z66YD

## Overview

- Holded is an ERP and invoicing tool that many Spanish SMEs use. This connector gives every approved Holded invoice a MONEI pay link. When the buyer pays, the connector records the payment on the invoice in Holded, and Holded marks the invoice paid.
- MONEI hosts the connector for many merchants. A merchant can self-host it by deploying their own AWS stack, as with saleor-monei.
- The draft in this repo (v0.1, 2026-12-08) is replaced, not extended. Read it only as a list of claims. The claims were checked against Holded's OpenAPI spec. Defects found:
  - A comma number format makes every link fail.
  - The link was meant for `notes`, an internal field that the buyer never sees.
  - A Holded payment can be recorded twice.
  - The old MONEI payment stays open at the old amount when a new one is made.
  - It serves one merchant only.
- The quality bar is the same as saleor-monei, WooCommerce and PrestaShop: CI with real tests, Playwright e2e against the MONEI test API, a release workflow, a `MONEI/Holded/<version>` User-Agent, and docs.
- **v1 scope (user decisions, 2026-12-10):** Connect with MONEI is in v1; buyer pages follow the invoice language (⚠️ except the first GET of a link, which follows `Accept-Language` until a pay POST has read the invoice: Holded webhooks carry the account language, not the invoice's (Task 1, `docs/holded-api-findings.md`), and a Holded read on approve or on GET would cost quota); the merchant sends the link (Copy link), and the connector sends no email in v1; opening the link shows a "Pagar" button and the click creates the payment; self-hosting = your own AWS stack; `orderId` = Holded invoice id; a disconnected connection keeps its keys 30 days (90 days at most) to record late payments.

## Context (from discovery)

- **Template:** `/home/dmitriy/Work/MONEI/saleor-monei` (1.0.1). Copy its layout and tooling, without its Saleor and storefront parts:
  - `service/{src,test/{unit,integration},ui}`, with `entries/{http,lambda,node,router,serveConfigUi}.ts`, `connect/{callback,messages,page,service,start}.ts` (Connect with MONEI through `Connect.start` and `Connect.exchange` of `@monei-js/node-sdk`; saleor's `begin.ts` needs the Saleor dashboard as `window.opener` and is not copied), `crypto/secrets.ts` (AES-256-GCM, key in SSM; `ENCRYPTION_KEY` only with `STAGE=local`), `deadline.ts`, `monei/{client,userAgent,errors,credentials}.ts`, `db/{table,locks,conflicts}.ts` (single-table DynamoDB through dynamodb-toolbox), `env.ts` (zod).
  - `service/serverless.yml` (osls; CloudFront sends `/api/*` to the API and the rest to the S3 UI; the policy forwards `Origin`; one `CriticalAlarm` on a `level: critical` log filter, lines 242-296), `buildspec.yml`, `Dockerfile` (dev and e2e stages only), `compose.yaml`, `Makefile`, `scripts/init-env.mjs`.
  - `e2e/` (Playwright, docker compose, cloudflared quick tunnels, `scripts/scan-logs.ts`, `test/{scan-logs,tunnel}.test.ts`, `specs/connect.spec.ts` (broker replaced by a stub page), `specs/smoke-remote.spec.ts`, `specs/support/hosted.ts` `completeHostedCardByCallback`).
  - `.github/workflows/{ci.yaml,e2e.yaml,publish.yml}`.
  - Integration tests intercept HTTP with `nock` and use DynamoDB Local (`service/test/integration/connect.test.ts` covers Connect, including "exchanges the code only once when two callbacks arrive concurrently").
  - Tooling: pnpm 12, Node 26, TypeScript 7, vite-plus lint, vitest 5.
- **Holded API v2:** the spec at https://api.holded.com/openapi/api2.json is the source of truth.
  - Auth is `Authorization: Bearer <key>`, with scopes per key. One server only (production). No sandbox, no third-party OAuth. A key has one level per resource (None / Read / Write / Full); Write gives no read, so a resource that is read and written needs Full. A missing scope answers 403 `detail: "Insufficient permissions: <scope> required."` (Task 1, `docs/holded-api-findings.md`).
  - Limits: 100 requests per minute and a monthly quota by plan (Light 0, Starter 500, Growth 2,000, Standard 7,500), per Holded account: every key and every other integration of the merchant share them. A 429 carries `Retry-After`, `X-RateLimit-Reset` and `X-RateLimit-Window` (`minute` or `month`). `GET /api/v2/usage` (`developers:usage.read`) returns the month's usage. Every answered call counts (404, 409 and 422 too), except a 403 for a missing scope. A 200 carries `x-api-usage` and `x-api-usage-remaining`, no `X-RateLimit-*`. Most calls take under 1 s, but Task 1 saw a 2-minute window with calls of 4-15 s.
  - Amounts are strings in the account's number format (comma by default). `X-Number-Format: dot` and `X-Decimals: <n>` change the output. Write amounts with a dot.
  - `GET /api/v2/invoices/{id}` (id pattern `^[a-f0-9]{24}$`) returns `document_number`, `contact_id`, `currency`, `language`, `status` (`failed|completed|pending|partial|cancelled`), `draft`, `payments_total`, `payments_pending`, `payments_detail[]`. `notes` is internal; `body` is printed.
  - `POST /api/v2/invoices/{id}/payments` (`sales:invoices.write`) takes `{amount (dot string), currency, treasury_id, date, description}` and answers 201 with `{status: <invoice status before this payment>}`. No idempotency key. It accepts an amount above the pending balance (`status: completed`, `payments_pending` negative), so Holded never refuses a second booking. A recorded payment shows at once in the invoice's `payments_detail[] {id, amount, date, bank_id}` (no description).
  - `GET /api/v2/payments?document_id=&document_type=invoice&type=collection` (`accounting:payments.read`) lists collections, but its items have no `description`, and the payment webhooks show `"Factura <number> "` instead of the description we send (Task 1, `docs/holded-api-findings.md`). The connector does not use it.
  - Webhooks: `POST /api/v2/webhooks` requires `{url, events}` and returns `secret` (`whsec_…`). It answers 409 `{message: "Account \"<holdedAccountId>\" already has a webhook subscribed to event \"<event>\""}` when another webhook of the Holded account (made by any key or integration) holds one of the events, and 422 when the URL is not public. Webhooks belong to the Holded account: a key deletes a webhook another key made (Task 1, `docs/holded-api-findings.md`). `GET /api/v2/webhooks` list items carry `id`, `url`, `events`, `enabled`. `GET /api/v2/webhooks/{id}` also returns `disable` (`at`, `reason`). `POST /api/v2/webhooks/{id}/enable` and `GET /api/v2/webhooks/events` exist. Events include `invoice.{create,update,delete,approve}` and `payment.{create,update,delete}`; there is no invoice cancel event. Recording or deleting a payment fires `invoice.update` (and `payment.create`/`payment.delete`); editing a payment's amount by API fires only `payment.update` and does not change the invoice. Approving fires `invoice.approve` (sparse body: `documentNumber`, `isDraft: false`) and `invoice.update` in the same second, in either order. `POST /invoices/{id}/cancel` answered 422 for approved invoices, and approved invoices cannot be deleted (422).
  - `GET /api/v2/treasury/accounts` lists treasury accounts. `GET /api/v2/contacts/{id}` returns `name`, `email`.
  - Webhook headers: `x-holded-webhook-{event,date,signature,id,account-id,version}`. The signature is `sha256=<lowercase hex>` of HMAC-SHA256 over the raw body, with the whole secret string (`whsec_` included) as the key. `x-holded-webhook-id` is the subscription id, not a delivery id. A failed delivery came again 66 s later with the same bytes, date and signature. The body is camelCase; its `language` is the account default, never the invoice's (Task 1, `docs/holded-api-findings.md`).
- **MONEI facts:**
  - A successful SALE is stored as operation status `AUTHORIZED` (`common/src/checkout/provider/redsys/response.ts:626-627`), which is public `SUCCEEDED` (`payments-service/src/lib/utils.ts:58-60`). A refund is a separate `REFUNDED` operation; the sale stays `AUTHORIZED` (`payments-service/src/getPayment/utils.ts:39-80`). `payments-service/src/validatePayment/checks/duplicate.ts:5-9` blocks a new payment whose `orderId` matches an operation that is `AUTHORIZED`, `PRE_AUTHORIZED`, `PAID_OUT`, or another `PENDING_PROVIDER`, at create and again at confirm. So with `orderId` = invoice id, MONEI allows one successful payment per invoice, refunded or not. `PENDING` is not blocked.
  - `createPayment` sets `autoRegenerate` when the body has no `completeUrl` and no `autoRecover` (`payments-service/src/createPayment/createPayment.ts:164-166`); the hosted page then sends a buyer on a finished link to another PENDING payment with the same `orderId` (`hosted-payment-service/src/showPayment/utils.ts:23-40,189`). We send `completeUrl`, `failUrl`, `cancelUrl` and `autoRecover: false`, so a declined buyer returns to our pay link, which makes a new payment we track.
  - The hosted page sends a paid payment to `completeUrl` and a FAILED one to `cancelUrl` (`hosted-payment-service/src/showPayment/showPayment.ts:88-101`). The payment page reads `?locale=xx` first (monei-js `apps/payment-page/src/i18n.ts`); this is undocumented, and `showPayment` drops the query on a merchant custom domain.
  - The public cancel (`payments-service/src/cancelPayment/handler.ts:28-33`) passes no `expectedStatus`. It answers 400 "The payment cannot be canceled" (`payments-service/src/lib/validateRelatedOperation.ts:27-33`) for a payment the buyer is confirming, and for one that became SUCCEEDED, FAILED or EXPIRED after our read. The public API shows a confirming payment as PENDING (`common/src/internals/payments.ts:291`).
  - `createPayment` validates `customer.email` (`z.email()`) and `customer.name` (XSS check) (`common/src/models/schemas/customer.ts`); a bad value answers 400. The default `expireAt` is 7 days.
  - Timestamps: `createdAt` and `updatedAt` are Unix seconds (`payments-service/src/getPayment/utils.ts:68`, `src/lib/utils.ts:150`); `updatedAt` can be absent.
  - MONEI sends a callback once per operation, and not for refunds (`payments-service/src/paymentResult/actions/handleCallback.ts:46-56,79-86`); a 2xx answer is final. A non-2xx answer is retried hourly: 30 times live (`common/src/config/prod.ts:154`), 3 times in test mode (`handleCallback.ts:108`). The first failed live callback emails the merchant admin.
  - The API key authorizer answers 401/403 for a rotated key, for a blocked or unapproved account, and on some transient read errors (`cognito-service/src/apiKeyAuthorizer/apiKeyAuthorizer.ts:231-236,291-294,310`).
- **Connect with MONEI:** a client must exist in `API_KEY_INTEGRATIONS` (`common/src/models/ApiKeyModel.ts:24`), the AppSync `ApiKeyIntegration` enum with lowercase values (`common/src/graphql/appSync/schema.graphql:2357`, `common/src/graphql/appSync/api.ts`, `appsync-service/src/schema/apiKeys.graphql:10-17`, checked by `appsync-service/src/schema/commonEnums.test.ts` against the installed common), the broker `CLIENTS: Record<ApiKeyIntegration, …>` with `moneiHosts` (`authorization-service/src/broker/integrations.ts:27,76-81`, test `integrations.test.ts:9-17`), the node-sdk `CLIENTS` (`monei-node-sdk/connect.ts:43-51`, `ConnectClient`; no `moneiHosts`, so `callbackProblem` refuses every MONEI-like host), and the dashboards label map (`dashboards/apps/dashboard/src/routes/-api-settings/scoped-api-keys-table.tsx:27`). Saleor was added in https://github.com/MONEI/common/pull/2763 and https://github.com/MONEI/appsync-service/pull/1048. Holded keeps the default integration scopes (`common/src/authorization/catalogue.ts:552-557`). The consent page can return a `live` and a `test` key (`Connect.exchange` → `{live?, test?, errors?}`, `authorization-service/src/broker/integrationApprove.ts:12,28-31`). Each Connect run mints new keys, capped at `ACTIVE_API_KEY_CAP = 20` per account (`account-service/src/utils/apiKeys.ts:7`), and the broker has no sign-in without a key, so Connect is used only to get the key, never as a login.
- **Docs repo:** `/home/dmitriy/Work/MONEI/docs` (default branch `master`). Sibling page `docs/accounting/odoo.mdx`; Spanish twins under `i18n/es/docusaurus-plugin-content-docs-docs/current/`; sidebar `sidebars.ts:54` (`items: ['accounting/odoo']`); changelog `docs/changelog.mdx`.

## Development Approach

- **Testing approach:** Regular (code first, then tests in the same task).
- Complete each task fully before the next. Small, focused changes. Every task that changes code adds or updates tests, and all tests pass before the next task.
- Each task registers its own routes in `service/src/entries/router.ts`, adds session routes to the shared "401 without a session" test, and adds guarded routes to the write-guard wiring test.
- Tests follow the user's Rule 8 and the MONEI conventions doc (D4, D7): call the module's interface; mock only at an I/O edge (Holded, MONEI and broker HTTP through `nock`, the AWS SDK, the clock); expected values are literals from the spec; no tautological tests, redundant variants or implementation-detail pins.
- Read the MONEI code conventions doc before you write code: `gh api repos/MONEI/claude-routines/contents/docs/code-conventions.md --jq .content | base64 -d`.
- Update this plan when the scope changes.

## Testing Strategy

- **Unit** (`service/test/unit`): pure rules only: money, link token, session cookie, Holded signature, pay decision, Madrid date, page language, User-Agent, env parsing.
- **Integration** (`service/test/integration`): HTTP routes through `entries/http.ts`, and repositories, against DynamoDB Local. Holded, MONEI and the Connect broker are intercepted with `nock`; Holded replies are the sanitized real responses from Task 1.
- **E2E** (`e2e/specs`): Playwright against the real MONEI test API and a real Holded account. Payments use the manual MONEI test key; the Connect buttons run against a stub broker page, as saleor `connect.spec.ts` (real consent needs a MONEI login and runs in the dev smoke). The service runs in docker compose behind a cloudflared quick tunnel. Each run uses its own `E2E-<run>` numbering series and cleans up.
  - Quota budget: one run is about ~~40~~ 75 Holded calls (➕ estimated in Task 18: start 4, specs about 60, cleanup 12; the smoke about 34). E2E runs weekly, on manual dispatch, and on same-repo PRs that change anything outside `docs/**` and `*.md`, one run at a time. Growth's 2,000 calls cover about ~~45~~ 26 runs a month.
- **Smoke:** `smoke-remote.spec.ts` against a deployed stage (run in Post-Completion).

## Progress Tracking

- Mark completed items `[x]` at once.
- Prefix new tasks with ➕ and blockers with ⚠️.
- Keep this plan in step with the work.

## Solution Overview

- **Hosting:** one codebase on Lambda (osls) behind CloudFront. Every server route is under `/api/`. The Node entry is for local development and e2e only.
- **Credentials:**
  - Holded: the merchant pastes an API key.
  - MONEI: Connect with MONEI (client `holded`), or a typed `pk_test_`/`pk_live_` key (other prefixes are refused). A typed key is checked with `paymentMethods.getAllowed()` → `{accountId, livemode}` (saleor `manualCredential.ts`), which sets the connection's mode. A Connect key's account and mode come from the broker offer.
  - All secrets are stored encrypted.
- **Connect flow:** the merchant picks Live or Test, then:
  1. `POST /api/connect/start` (write guard) takes `{holdedKey, mode}` for a new connection, or `{}` with a session for Reconnect (➕ Task 15: no `mode` field; the connection's own mode). A new connection first passes the Holded checks (below). The route stores a Connect state (`holdedKey` encrypted or `connectionId`, `mode`, verifier, nonce hash, 10-minute TTL), sets the nonce cookie `__Host-holded-connect-<state>` (one cookie per state, so a second start in another tab does not break the first; `HttpOnly; Secure; SameSite=Lax`, as saleor `service.ts:19` and `begin.ts:106`) on its own response, and returns the broker URL from `Connect.start("holded", redirectUri, MONEI_CONNECT_URL)`. The UI then navigates to it. There is no begin route, so a state link sent to another person fails at the callback (no nonce cookie in that browser).
  2. `GET /api/connect/callback` checks the nonce cookie against the state, consumes the state once (conditional), and calls `Connect.exchange`. Only the offer of the chosen mode is used. No offer for that mode → an error page with the broker code (for example `not_approved`), nothing saved. An offer for the other mode is not stored. Every page after the exchange that does not keep a minted key (other mode, refusal, "already connected") tells the merchant to revoke the "Holded" key of that time in MONEI (Settings → API Access): the broker only adds keys (`account-service/src/createIntegrationApiKey/createIntegrationApiKey.ts`), and 20 active keys (`ACTIVE_API_KEY_CAP`) block every Connect plugin of the account.
     - New connection: create it (below) and set the session cookie.
     - Reconnect: the connection comes from `STATE#.connectionId`, never from the session cookie (the browser does not send a Strict cookie on the redirect back from the broker). Refused when that connection is disconnected or the offer's `accountId` differs from the stored one; otherwise `moneiKey` is replaced and a session cookie is set. The page tells the merchant to revoke the old key.
     - Budget (HTTP API stops at 30 s): the exchange gets up to 20 s (the broker redeems the code, then creates the key with a 15 s timeout and 9 s minimum, `authorization-service/src/broker/integrationToken.ts:31-40,150`; `Connect.exchange` has no abort signal, so this is a `Promise.race`). The connection is saved right after. The webhook step of connection creation runs only if at least 6 s are left; otherwise the connection is kept with `health.webhook: missing` and the page offers Recreate.
  - Manual path: `POST /api/connection {holdedKey, moneiKey}` runs the Holded checks, `getAllowed` and creation in one request.
- **Holded checks:** read probes (`listTreasuries`; `getInvoice` and `getContact` on the well-formed missing id `000000000000000000000000`, expecting 404) and a write probe (`POST /invoices/000000000000000000000000/payments`, expecting 404; Task 1: Holded checks the scope first, so a missing `sales:invoices.write` gives 403). A 403 names the missing scope in `detail`. Then list the webhooks. A webhook with our URL means exactly our host and the path `/api/webhooks/holded/<connectionId>`; every other webhook is left alone. "Ours" means our URL and an `id` equal to that connection's stored `webhookId` (the `connectionId` is readable in every pay token, so anyone can point a webhook of their own Holded account at it; the `id` match stops that). A webhook with our URL for a disconnected or unknown connection, or with a wrong `id`, is deleted. One of ours for another active connection refuses with "Another MONEI connection (maybe in test mode) uses this Holded account. Sign in and disconnect it first." A key change passes the checks with the connection being edited excluded.
- **Connection creation** (shared by Connect and the manual path): one connection per MONEI account (test and live are separate MONEI accounts): connection + `ACCT#` guard in one conditional transaction; a conflict refuses with "This MONEI account is already connected. Sign in instead." and creates no webhook. Then list the webhooks again (a second connect may have finished since the start checks), create the webhook to `/api/webhooks/holded/{connectionId}` for `invoice.approve`, `invoice.create`, `invoice.update` and `invoice.delete` (Task 1: every change of the pending amount fires `invoice.update`, so `payment.*` is not needed, and fewer events mean fewer 409s), and store its id and secret encrypted. A 409 names the event that another webhook of the Holded account already holds; the page shows that event ("another Holded integration already receives `<event>`"). If the webhook step fails (409, 422, other) or has no time left, the connection is kept with `health.webhook: missing`, the merchant is signed in, and the page shows the reason and "Recreate webhook" (so no minted MONEI key is thrown away).
- **Session:** a stateless cookie, HMAC-signed `{connectionId, exp}`, HttpOnly, Secure, SameSite=Strict, Max-Age 12 h. Every session route reads the connection; a disconnected connection answers 401. The cookie is set by connection creation, by Reconnect, and by `POST /api/session`, which only signs in and never changes keys:
  - `{holdedKey}`: list the webhooks with that key; ours (URL and `id` match) for an active connection gives the `connectionId` (1 Holded call; webhooks belong to the Holded account (Task 1: a 409 and a delete across keys), so any key of that Holded company with Webhooks Full works and a lost key is replaced in Holded; ⚠️ the list works with the Full key (Task 9), but whether a second key sees a webhook the first key made was not run);
  - `{moneiKey}` (`pk_` only): `getAllowed` → the `ACCT#` guard → the connection. It is the way in when our webhook is gone.
- **Key replacement:** `PUT /api/connection` accepts `holdedKey` (Holded key change, below), `moneiKey` (`pk_` only, `getAllowed` must give the same account and mode), and `treasuryId`. Reconnect with MONEI is the other way to replace the MONEI key.
- **Write guard:** `POST /api/connect/start`, `POST /api/connection`, `POST|DELETE /api/session`, `PUT|DELETE /api/connection`, `POST /api/connection/webhook` and `POST /api/bookings/{id}/retry` accept only an `Origin` exactly equal to `PUBLIC_BASE_URL`. The pay form POST, the MONEI callback, the Connect callback (state + nonce) and the Holded webhook (signature) are not guarded.
- **Health** (one `health` field per connection: `webhook` `ok|disabled|missing`, `holdedKey` `ok|invalid`, `checkedAt`), checked daily by the sweep for active connections with `GET /api/v2/webhooks/{webhookId}`:
  - disabled → enable it, keep `disabledAt` from `disable.at`; the UI says that invoices approved since then have no link;
  - 404 → `missing`; the UI offers "Recreate webhook" (`POST /api/connection/webhook`), which runs the webhook step of connection creation (list, delete webhooks with our URL and a wrong `id`, create) for the same `connectionId` and stores the new id and secret, so links keep working;
  - 401 → `holdedKey: invalid`; the UI asks for a new Holded key;
  - 200 → `{webhook: ok, holdedKey: ok}`; a successful Recreate sets `webhook: ok`, and a successful booking POST sets `holdedKey: ok`, so a transient failure never leaves a warning forever; ➕ (Task 14) after an enable the health stays `disabled` with `disabledAt` (invoices approved meanwhile still have no link) until the next daily check finds the webhook enabled; every outcome (429, 5xx, 403, timeout too) stamps `checkedAt`, so a failing check costs one Holded call a day;
  - every health write is conditional on the Holded key ciphertext the request used, so a late 401 for an old key cannot mark a new key invalid.
  - `GET /api/connection` also calls `getAllowed` with the stored MONEI key on every config page load and shows a warning on 401 or 403 (no stored flag).
  - Bookings and pay errors log at `level: critical` (one alarm, as saleor). On a disconnected connection a MONEI 401 or 403 logs at warning level (the merchant was told to revoke the old key).
- **Holded quota:** a 429 with `X-RateLimit-Window: month` is `monthLimit` (wait until `X-RateLimit-Reset`); every other 429, 5xx and timeout is `retryable`. A `toBook` row waiting for the reset shows "waiting for the Holded quota reset" in the UI.
- **Test mode:** the UI shows a banner that test payments are recorded as collections in the connected Holded account; booking descriptions start with `MONEI TEST` (⚠️ Task 1: Holded's payment webhooks show `"Factura <number> "`, not our description, so the banner is the reliable signal).
- **Invoice rows:** the approve webhook (`invoice.approve`, and `invoice.create` with `isDraft` false) upserts the invoice (`documentNumber` only; the webhook's `language` is the account default, so it is never stored) with its owned fields only, with no Holded call. The events come in either order and may come twice, so the upsert is idempotent. Drafts write nothing. The pay POST stores `language` from the invoice it reads.
- **Pay link:** `/api/pay/{token}`. The token is base64url `{connectionId, invoiceId}` plus an HMAC with a key derived (HKDF) from the service key. No expiry, because the amount is read live. The merchant copies it from the config page's invoice list (Copy link) into their own email or message.
- **Pages:** server-rendered and escaped. Page language: the invoice `language` (the invoice row's value, stored by the first Holded read of a pay POST) when it is one of `es`, `ca`, `en`, `fr`, `pt`; else the best supported `Accept-Language` choice; else `es`. So the first GET of a link follows `Accept-Language`, and every page after a pay POST, and the MONEI page, follow the invoice.
- **GET has no side effects.** `GET /api/pay/{token}` shows the invoice number and a "Pagar" button from our own row, with no MONEI or Holded call, so mail scanners and link previews cost nothing. ➕ (Task 13) On a disconnected connection it shows "Enlace no válido" (except `return=1`). `POST /api/pay/{token}` does the work.
- **Pay on POST:**
  1. Take the invoice lock (held → "Pago en curso"), then read the connection: disconnected → "Enlace no válido". A disconnect that lands after this read is harmless: the new payment's callback is still booked (a disconnected connection keeps booking for 30 days).
  2. Read the current MONEI payment and the booking (our table). Read the live invoice from Holded, except in two cases: the payment is paid and its booking row is missing, `toBook` or `failed` (`book` and `paid` need no invoice); or the invoice row's cached Holded read (`holded {pendingAmount, currency, status, draft, readAt}`) is less than 5 minutes old, which is used instead. Every Holded read refreshes the cache, so presses of "Pagar" by anyone with the link cost at most one Holded read per invoice per 5 minutes (MONEI reads cost no Holded quota).
  3. Run the pure `decidePayAction`. Order: a paid payment with no booking row or a `toBook` row that is due → `book` (first, even on a completed or cancelled invoice, because the money was received); a paid payment with a `toBook` row not yet due or a `failed` row → `paid`; then the invoice state; then the payment state. Actions:
     - `reuse`: the PENDING payment has the pending amount; redirect to it;
     - `replace`: the PENDING payment has another amount; cancel it, then create a new one;
     - `cancelOnly`: the invoice is no longer payable but a PENDING payment exists; cancel it, then "Nada pendiente";
     - `create`: no payment, or FAILED, CANCELED or EXPIRED;
     - `book`: book it, then "Gracias";
     - `paid`: "Gracias" without a Holded call;
     - `nothingPending`: draft, cancelled, completed, or pending ≤ 0;
     - `contactMerchant`: a paid or REFUNDED payment exists and an amount is still pending (MONEI refuses a new payment for this `orderId`), or the invoice is not EUR (➕ review fix: a PENDING payment of a non-EUR invoice is cancelled first, as the webhook does);
     - `inProgress`: PENDING_PROCESSING.
  4. After a cancel 400, read the payment again and decide once more; still PENDING → "Pago en curso".
  5. A create reads the contact (`name`, `email`), then sends `orderId` = invoice id, `autoRecover: false`, `description` in the page language ("Factura <documentNumber>", "Invoice <documentNumber>", …), `callbackUrl`, `completeUrl`, `failUrl`, `cancelUrl`, and the contact's email and name only when they pass MONEI's checks (else left out; the hosted page asks the buyer). It writes a `PAY#<paymentId>` row and sets the current payment (`paymentId`) on the invoice row before the redirect. ➕ (Task 13) A create from the cached invoice read sends no `customer` (the cache has no contact id; the hosted page asks the buyer). ➕ (review fix) A contact read that gets a Holded 404 (the merchant deleted the contact) sends no `customer` either; a contact 5xx still shows "No disponible". A booking drops the invoice row's cached read, and a cached read is written only when no change event arrived since the writer read the row (`holdedChanges`).
  6. Every redirect to a MONEI payment (`create` and `reuse`) goes to `nextAction.redirectUrl` with `locale=<page language>` set through the `URL` API (the URL may already have a query). ➕ (Task 13) A redirect is 303. A PENDING payment with no `redirectUrl`, or with `nextAction.type` `COMPLETE` (the provider answered; MONEI points at our own `completeUrl`, `payments-service/src/getPayment/nextAction.ts`), shows "Pago en curso".
  7. A create 400 for a duplicate `orderId` → "Contacta con el comercio"; any other create 400 → "No disponible" and a log of the MONEI message. ➕ (Task 13) Only "has already been paid/authorized" is that duplicate; "is pending processing" (another payment of the invoice is confirming) → "Pago en curso". A MONEI 401 or 403 → "No disponible" and a critical log. A Holded 429 or 5xx → "No disponible". A Holded 404 → cancel a PENDING payment, then "Nada pendiente".
- **Paid statuses:** `SUCCEEDED`, `PAID_OUT`, `PARTIALLY_REFUNDED` are booked for the payment's original `amount`. The booking date is the Madrid date of `paidAt`: `updatedAt` when first seen as SUCCEEDED (the success time), else `createdAt` (first seen as PAID_OUT or PARTIALLY_REFUNDED, when `updatedAt` is the payout or refund time; also when `updatedAt` is absent). `REFUNDED` before booking is never booked (`skipped`). No AUTH flow, so AUTHORIZED does not occur.
- **Return URLs:** `completeUrl` = `/api/pay/{token}?return=1`; `failUrl` and `cancelUrl` = `/api/pay/{token}`. With `return=1`, GET reads the MONEI payment: paid → book only under the `decidePayAction` rule, then "Gracias"; PENDING_PROCESSING → "Pago en curso"; else the pay page. This also works on a disconnected connection, so a buyer who just paid never sees "Enlace no válido".
- **Invoice changes:** on `invoice.update` and `invoice.delete` for an invoice whose current payment is PENDING, re-read the invoice under the lock. Cancel the payment when the pending amount differs, or the invoice is gone (404) or not payable. A cancel 400 with the payment still PENDING means the buyer is paying the old amount: answer 200 and leave it. Skip the re-read when there is no current PENDING payment (this includes the event our own booking fires). Lock held or Holded 429/5xx → 503, so Holded redelivers. ➕ (Task 13) With no current payment, or a FAILED, CANCELED or EXPIRED one (the states a pay POST creates from), the route takes the invoice lock too: held → 503, because a pay POST may be creating a payment from an invoice read older than this change; the redelivery sees the new payment and cancels it on an amount change. After taking the lock it reads the invoice row again; a current payment other than the one it read first → 503. A paid current payment answers 200 before any lock, so the update our own booking fires never waits.
- **Booking (record the payment in Holded, at most once):**
  - Callback: the body is used only for its payment `id`; no signature check. Unknown or purged connection → 204. No `PAY#<paymentId>` row of this connection → 401 with no MONEI fetch (as saleor `handlers/callbacks/monei.ts:82-85`), so a forged id costs nothing; the route keeps saleor's throttle (`serverless.yml:120-127`). Fetch the payment with the connection's key and act on the fetched data only (fetch 404 → 204; other fetch error → 502, so MONEI retries; a 401 or 403 also logs critical). Ignore it (204) unless `accountId` and `livemode` match the connection and `orderId` names an invoice row of this connection. On a paid status, write the `toBook` marker (`paidAt`, `amount`, `method`) without a lock, only when no booking row exists (the callback is unauthenticated, so a replay must not re-arm a `failed` row the merchant may have recorded by hand); a failed marker write → 500. Then, only for a new or due `toBook` row, try `bookPayment` under the lock (a held lock leaves the marker for the sweep; a replay of a waiting row does not skip its backoff) and answer 200. A Holded failure stays in the marker; it never reaches MONEI.
  - `bookPayment` (caller holds the lock) runs only on a missing row or a `toBook` row; a `failed` row is booked again only after Retry, because the merchant may have recorded it by hand:
    1. If `postedAt` is less than 2 minutes old, set `nextAttemptAt` to `postedAt` + 2 minutes and stop (Holded may still be writing an earlier POST).
    2. Read the invoice from Holded. If the row has `postedAt` (an earlier POST may have landed), look for a `payments_detail` entry whose `id` is not in the row's `knownPaymentIds` and whose amount equals the booking amount; if one exists, mark it `booked` with that `holdedPaymentId`. (Task 1: Holded keeps no description we can search, so the booking is found by the invoice's payment ids.) A payment of the same amount that the merchant records by hand in that window also matches; that is the safe side, because Holded accepts an overpayment.
    3. Read the payment from MONEI; REFUNDED → `skipped`, stop. Claim the POST with a conditional `markPosted` (`postedAt` absent or older than 2 minutes) that also stores `knownPaymentIds` = the `payments_detail` ids read in step 2; if the claim fails, stop. POST with `treasury_id` (the connection's `treasuryId`; left out when unset), the Madrid date of `paidAt` and the description `MONEI <paymentId> · <method>` (`MONEI TEST …` in test mode); mark it `booked`.
    4. `retryable` keeps `toBook` with an exponential `nextAttemptAt` (15 minutes doubling, capped at 6 h); after 20 attempts it becomes `failed`. `monthLimit` keeps `toBook` until `X-RateLimit-Reset`, and a Holded 401 keeps it 6 h and sets `health.holdedKey: invalid`; neither spends an attempt. Any other 4xx → `failed` with `holdedStatus`. Every `failed` logs at critical level. A `failed` row shows in the UI with Retry, which sets `toBook` again.
    5. `markToBook` and `retry` set `nextAttemptAt` to now. `booked`, `failed` and `skipped` remove the row from the `due` index.
- **Sweep** (every 15 minutes): list connections through the sparse `conns` index; for each, query its `due` partition for at most 20 rows due now, so one connection's backlog never delays another. Then the daily health check of active connections (`health.checkedAt` older than a day), then purges (below). No scan of PENDING payments: callbacks retry, and `book` on POST and `return=1` covers the rest; in test mode only 3 callback retries exist (README).
- **Disconnect (soft):**
  1. The UI first lists `toBook` and `failed` bookings ("not recorded in Holded yet; record `failed` ones by hand").
  2. One transaction sets `disconnectedAt` and deletes the `ACCT#` guard, so the merchant can connect again at once (new `connectionId`). ➕ (review fix) A transaction that loses a write conflict while the connection stays active answers 409 and deletes no webhook.
  3. Delete the Holded webhook. Any error is logged and ignored: the webhook route answers 404 for a disconnected connection, and the next connect deletes the stale webhook.
  4. A disconnected connection keeps its keys and rows. Its links show "Enlace no válido" on POST, its webhook route answers 404, its sessions get 401, and callbacks, `return=1` and the sweep still book. Its `toBook` and `failed` bookings stay visible in the new connection's config page under "Previous connection" (same `moneiAccountId`, through an `ACCT#<moneiAccountId>` / `PREV#<connectionId>` item that the disconnect transaction writes and the purge deletes before the `CONN` item), with Retry. The UI tells the merchant to revoke the old MONEI key once nothing is left to book.
  5. The sweep purges a disconnected connection after 30 days once it has no `toBook` or `failed` booking, and after 90 days in any case; from day 30 the "Previous connection" list shows the purge date. A purge deletes up to 500 items per run, the `CONN` item last.
- **Holded key change:** the new key must pass the Holded checks (current connection excluded) and prove it belongs to the same Holded company: `GET /api/v2/webhooks/{webhookId}` → 200, or, when the webhook is missing, `getInvoice` on the newest invoice we hold a row for → 200 (no rows: accepted, there are no links to protect). Else it is refused. The merchant can then press Recreate with the new key. ➕ (review fix) A `getWebhook` 404 also falls back to the newest-invoice read, because the daily check may not have marked the webhook missing yet (the old key is revoked, or the webhook was deleted in Holded); the key change then sets `health.webhook: missing`. With no invoice row after a live 404 the key is refused: a 404 does not tell a deleted webhook from another company, and the old webhook may still deliver events. It sets `health.holdedKey: ok`. The webhook, its secret and the `connectionId` stay the same, so links keep working.
- **Out of scope for v1:** sending the invoice email with the link (follow-up: `POST /invoices/{id}/send` with the link in `message`); printing the link on the invoice; refunds sent to Holded; fee entries; links for invoices approved before connect or while the webhook was disabled or missing; more than one Holded account per MONEI account; non-EUR invoices; a MONEI dashboard Integrations page; revoking MONEI keys for the merchant; Docker self-hosting.

## Technical Details

**Single table** `holded-monei-<stage>` (PK/SK, TTL on `expiresAt`):

| Entity | PK | SK | Fields |
| --- | --- | --- | --- |
| Connection | `CONN#<connectionId>` | `CONN` | `moneiAccountId`, `mode`, `moneiKey` (enc), `holdedKey` (enc), `webhookId?`, `webhookSecret?` (enc; absent while `health.webhook` is `missing`), `treasuryId?`, `health {webhook, disabledAt?, holdedKey, checkedAt}`, `disconnectedAt?`, `createdAt` |
| Account guard | `ACCT#<moneiAccountId>` | `CONN` | `connectionId` (unique; written in one transaction with the connection) |
| Previous connection (➕ review fix) | `ACCT#<moneiAccountId>` | `PREV#<connectionId>` | `connectionId` (written by the disconnect transaction; the purge deletes it before the `CONN` item) |
| Connect state | `STATE#<state>` | `STATE` | `holdedKey?` (enc, new connection), `connectionId?` (Reconnect), `mode`, `verifier`, `nonceHash`, `expiresAt` (10 min), as saleor `connectStates` |
| Invoice | `CONN#<connectionId>` | `INV#<invoiceId>` | `documentNumber`, `language?`, `paymentId?`, `holded? {pendingAmount, currency, status, draft, readAt}` (pay quota guard), `holdedChanges?` (➕ review fix: change events and bookings seen; a cached read is written only when it did not move since the writer read the row), `approvedAt` |
| Payment | `CONN#<connectionId>` | `PAY#<paymentId>` | `invoiceId`, `createdAt` (the callback's proof that we made the payment) |
| Booking | `CONN#<connectionId>` | `BOOK#<paymentId>` | `invoiceId`, `amount`, `method`, `paidAt`, `state` (`toBook`/`booked`/`failed`/`skipped`), `holdedStatus?`, `attempts`, `postedAt?`, `knownPaymentIds?` (the invoice's Holded payment ids at the claim), `holdedPaymentId?`, `nextAttemptAt?`, ➕ `waitingFor?` (`holdedQuotaReset` while a `toBook` row waits for a month 429 reset; removed by every other transition) |
| Lock | `LOCK#<connectionId>#<invoiceId>` | `LOCK` | as in saleor `db/locks.ts` |

Two sparse GSIs, both created by `ensureLocalTable` and `serverless.yml`:
- `conns` (PK `CONNS`, SK `connectionId`): on every Connection item.
- `due` (PK `DUE#<connectionId>`, SK `nextAttemptAt#<paymentId>`): only on `toBook` bookings.
- ➕ Attribute names (Task 6): `conns` = `connsPK` (always `CONNS`) / `connectionId`; `due` = `duePK` / `dueSK`, where `dueSK` is `nextAttemptAt` zero-padded to 16 digits, `#`, the payment id. Both projections are `ALL`. Leaving `toBook` removes `nextAttemptAt`, `duePK` and `dueSK`.
- ➕ Time unit (Task 6): every stored time (`createdAt`, `approvedAt`, `readAt`, `checkedAt`, `disabledAt`, `disconnectedAt`, `paidAt`, `postedAt`, `nextAttemptAt`) is epoch milliseconds; only the TTL `expiresAt` is epoch seconds. Amounts are cents.

**Money:** read with `X-Number-Format: dot` and `X-Decimals: 2`. `parseHoldedAmount` uses string math: `"1234.56"` → 123456, `"1.5"` → 150, `"121"` → 12100, `"-21.00"` → −2100; it refuses a comma, a thousands separator and more than 2 decimals. `formatHoldedAmount(123456)` → `"1234.56"`. EUR only.

**Routes** (all under `/api/`):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/` and `/assets/*` | Config UI (S3 + CloudFront; `serveConfigUi` locally) |
| POST | `/api/connect/start` | Holded checks, Connect state, nonce cookie, broker URL |
| GET | `/api/connect/callback` | Connect with MONEI: new connection or Reconnect |
| POST | `/api/connection` | Manual connect (`holdedKey`, `moneiKey`) |
| POST, DELETE | `/api/session` | Sign in with a Holded key or a MONEI key; sign out |
| GET, PUT, DELETE | `/api/connection` | Read (health, MONEI key check); update (Holded key, MONEI key, treasury); disconnect |
| POST | `/api/connection/webhook` | Recreate a missing webhook |
| GET | `/api/treasuries` | Treasury accounts for the picker |
| GET | `/api/invoices` | 50 recent invoices with link and booking state, plus "Previous connection" bookings |
| POST | `/api/bookings/{paymentId}/retry` | Set a `failed` booking back to `toBook` |
| POST | `/api/webhooks/holded/{connectionId}` | Holded events |
| GET, POST | `/api/pay/{token}` | Pay page; pay on POST |
| POST | `/api/callbacks/monei/{connectionId}` | MONEI payment callback |
| (schedule) | `sweep` | Every 15 minutes |

**User-Agent:** `MONEI/Holded/<package version> (Node v<x>)`. The Holded client sends it too.

**Holded quota per payment:** about 5 calls (invoice and contact read at pay, invoice read and POST at booking, webhook-driven re-reads), plus at most 1 per 5 minutes for extra presses of "Pagar", about 30 a month per connection for the health check, and 1 per sign-in with a Holded key. Approving an invoice costs nothing. Shared with the merchant's other Holded integrations. Starter (500) fits about 80 payments a month; Growth is recommended.

**Tuning values** (each a constant in one module):

| Value | Where | Why |
| --- | --- | --- |
| 5 minutes | pay quota guard | Bounds the Holded reads a buyer (or anyone with the link) can cause by pressing "Pagar" again; after that the invoice may have changed. |
| 2 minutes | booking quiet period after a POST | Longer than the Holded request deadline (12 s) plus the time a payment takes to show in the invoice's `payments_detail` (Task 1: under 1 s). |
| 12 s, capped by the request deadline | Holded request timeout | Task 1 saw calls of 4-15 s in one slow window; 8 s would have cut 3 of 53 calls. `deadline.ts` caps each call at the time left, so a pay POST (invoice read, contact read, MONEI create) stays inside the 30 s HTTP API limit. |
| 20 attempts, 15 min doubling to 6 h | booking backoff | About 4 days (91.75 h; ➕ Task 22: was "about 3 days") of retries for Holded outages; a month 429 or a Holded 401 spends none. |
| 20 rows per connection, 15 minutes | sweep | 80 bookings per hour per connection, far above expected volume, inside the Lambda deadline. |
| 10 minutes | Connect state | Time to finish the MONEI consent screen. |
| 20 s / 6 s | Connect callback: exchange limit / minimum left for the webhook step | HTTP API stops a request at 30 s; the broker needs 9-15 s for a cold key create. |
| 30 / 90 days | disconnect retention | MONEI payments expire after 7 days, so 30 days covers every late payment; 90 days bounds how long keys are stored. |
| 500 items | purge batch | Fits one sweep run inside the Lambda deadline. |

## What Goes Where

- **Implementation Steps:** code, tests, CI and docs in this repo; the Connect client registration in `common`, `appsync-service`, `authorization-service`, `account-service`, `monei-node-sdk` and `dashboards`; the docs page in `docs` (each marked with `**Repo:**`).
- **Post-Completion:** releases and deploys of those repos; CodeBuild, SSM and DNS setup; the dev and prod deploys; the smoke run with Connect; the MONEI-owned paid Holded plan; the Lion King pilot; making the repo public.

## Implementation Steps

### Task 1: Spike the open Holded API questions on the trial account

**Preconditions (a person does these; exec stops when one is missing):**
- Holded trial account: done 2026-12-10 (login `dn@monei.com`, password in 1Password, ends about 2026-12-24, number format already comma, API Tokens and Webhooks available).
- `e2e/.env` (gitignored, mode 600) holds:
  - `HOLDED_E2E_API_KEY` ("MONEI e2e full", done 2026-12-10): Holded sets one level per resource (None / Read / Write / Full), not single scopes. Write on invoices, invoicing settings, contacts, payments and webhooks; Read on banks and usage;
  - `HOLDED_NARROW_API_KEY` ("MONEI e2e narrow", done 2026-12-10): the same with Read on invoices, for the scope probe;
  - ⚠️ Task 1 found that Write gives no read. Before Task 17, a person replaces `HOLDED_E2E_API_KEY` with a key with Full on invoices, contacts, payments and webhooks, Write on invoicing settings, and Read on banks and usage.
  - `MONEI_TEST_API_KEY`.

Tasks 7, 9, 10, 11, 12, 13, 17 and 18 use this task's fixtures and findings.

**Files:**
- Create: `docs/holded-api-findings.md`
- Create: `service/test/fixtures/holded/*.json` (sanitized real responses)

- [x] call `GET /api/v2/usage` first and stop the spike at 150 Holded calls (53 used; Write gives no read: the full key gets 403 on every read but banks and usage, so later keys need Full) (the trial quota must also cover e2e until 12-24); check that both keys answer `GET /api/v2/invoices?limit=1`, and whether a Write level also allows reads (if not, the full key needs Full, and the docs page asks for Full); record `GET /api/v2/usage`, the rate-limit headers, and whether list and read calls count against the quota
- [x] scope probe: record status and body when a key lacks a scope, for a read and a write. With the narrow key, call `POST /invoices/000000000000000000000000/payments` and record whether Holded answers 403 (scope checked first) or 404
- [x] webhooks (not run, no key had a webhook read level: `GET /webhooks/events`, list and `GET /webhooks/{id}` visibility per key; not run: revoking a key (UI only, would break the e2e key) and approved-at-creation (account setting only); cancel events not seen, cancel answers 422): record `GET /api/v2/webhooks/events`. Create a webhook to a cloudflared quick tunnel, then a second webhook for `invoice.*` to another URL, and record whether Holded answers 409. Check whether a second API key sees the first key's webhook in the list and through `GET /webhooks/{id}`, and whether revoking the key that created a webhook deletes or disables it. Record headers and bodies of `invoice.create`, `invoice.approve`, `invoice.update`, `invoice.delete` (for an invoice approved later and one approved at creation), and whether the body holds `language`. Record which events fire when a payment is recorded on an invoice by API, and when an invoice is cancelled. Settle the signed string (raw body or `<date>.<body>`) and the hex case. Record whether a redelivery keeps the same `x-holded-webhook-id` and date
- [x] check that `X-Number-Format: dot` and `X-Decimals: 2` turn the comma account's amounts into dot strings, with an invoice of 1,234.56; record the `language` values Holded uses
- [x] check `POST /invoices/{id}/payments` (`GET /payments` not run, no payments read level; its spec item has no `description`): a partial amount, then an amount above the pending balance (accepted or refused, with which status?); `status` and `payments_pending` after each; how fast the payment appears in `GET /api/v2/payments?document_id=`, and whether its `description` is exact (`·` included)
- [x] cleanup: can an approved invoice, its payments, a contact and a numbering series be deleted? Record each status (Verifactu may lock approved invoices)
- [x] write `docs/holded-api-findings.md` (question, answer, date) and save sanitized responses as fixtures (no personal data). The signature fixture keeps the `whsec_` secret of its spike webhook, deleted after the capture, so the test can verify it. Never print a webhook create response or use `curl -v`; write responses to files and print chosen fields
- [x] update this plan where a finding changes it (webhook events and visibility per key, the 409 message, the write probe, overpayment handling, the 2-minute quiet period, the language source, the Task 17 cleanup strategy)

### Task 2: Register `holded` as a Connect client in common

**Repo:** /home/dmitriy/Work/MONEI/common

**Files:**
- Modify: `src/models/ApiKeyModel.ts`, `src/graphql/appSync/schema.graphql`, `src/graphql/appSync/api.ts`, `docs/authorization.md`

- [x] add `'holded'` to `API_KEY_INTEGRATIONS` and the lowercase value `holded` to the AppSync `ApiKeyIntegration` enum, following https://github.com/MONEI/common/pull/2763; no change in `src/authorization/catalogue.ts` and no new test row: `holded` takes the default branch of `integrationKeyScopesOf`, which the prestashop, magento and sylius rows in `src/authorization/catalogue.test.ts` already pin; the `.each` over `API_KEY_INTEGRATIONS` in `src/internals/apiKey.test.ts:95` checks only that the enum accepts `holded` and refuses `customers:read`
- [x] run the common tests; they must pass; open the PR (branch `feat/holded-connect-client`): https://github.com/MONEI/common/pull/2835

### Task 3: Allow `holded` in appsync-service, the Connect broker and account-service

**Preconditions:** a `@monei/common` release with Task 2. Without it these PRs cannot go green (`commonEnums.test.ts` and the `Record<ApiKeyIntegration, …>` type read the installed common): exec records ⚠️, skips this task and continues; it is redone once common is released.

**Repo:** /home/dmitriy/Work/MONEI/appsync-service, /home/dmitriy/Work/MONEI/authorization-service, /home/dmitriy/Work/MONEI/account-service

**Files:**
- Modify (each repo): `package.json`, `pnpm-lock.yaml` (common bump)
- Modify (appsync-service): `src/schema/apiKeys.graphql`
- Modify (authorization-service): `src/broker/integrations.ts`, `src/broker/integrations.test.ts`

- [x] appsync-service: bump common; add lowercase `holded` to the enum, following https://github.com/MONEI/appsync-service/pull/1048; run its tests (`commonEnums.test.ts`); open the PR — https://github.com/MONEI/appsync-service/pull/1088 (stacked on https://github.com/MONEI/appsync-service/pull/1087, merge after it)
- [x] authorization-service: bump common; add a `holded` entry to `CLIENTS` with name "Holded", callback `/api/connect/callback`, `moneiHosts: ['holded.monei.com', 'holded.monei-dev.com']`, as the saleor entry; add `{id: 'holded', name: 'Holded'}` to the "each common integration has its display name" test, and one row: a callback on `holded.monei.com` is refused for another client (`moneiHosts` is per client); open the PR — https://github.com/MONEI/authorization-service/pull/167
- [x] account-service: bump common; run its tests; open the PR — https://github.com/MONEI/account-service/pull/1485

### Task 4: Add `holded` to the node SDK and the dashboards key table

**Repo:** /home/dmitriy/Work/MONEI/monei-node-sdk, then /home/dmitriy/Work/MONEI/dashboards

**Files:**
- Modify (node-sdk): `connect.ts` and its test
- Modify (dashboards): `apps/dashboard/src/routes/-api-settings/scoped-api-keys-table.tsx` (label map); `apps/dashboard/src/api/generated.ts` (regenerated after the appsync-service deploy)

- [x] node-sdk: add `holded` to `CLIENTS` (so `ConnectClient` includes it) with callback `/api/connect/callback`; copy the saleor rows: a self-hosted `https://pay.example.com/api/connect/callback` is accepted, the same URL with `?x=1` gives `callbackPath`; open the PR: https://github.com/MONEI/monei-node-sdk/pull/33
- [ ] dashboards: add `[ApiKeyIntegration.HOLDED]: 'Holded'` (as `SALEOR` at line 27) to the label map once `generated.ts` has the value; run its typecheck and tests; open the PR (if the enum is not deployed yet, record ⚠️ and continue) ⚠️ waits for appsync-service deploy (Task 3)

### Task 5: Replace the draft with the saleor-monei scaffold

**Files:**
- Delete: `src/*`, `test/*`, `TESTING.md`, `.env.example` (draft), `docs/holded.md`
- Create: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.nvmrc`, `tsconfig.base.json`, `vite.config.ts`, `service/package.json`, `service/tsconfig.json`, `service/src/{env,log,deadline}.ts`, `service/src/entries/{http,router}.ts`, `scripts/init-env.mjs`, `.env.example`, `Dockerfile`, `compose.yaml`, `Makefile`, `.github/workflows/ci.yaml`, `.github/CODEOWNERS`, `.gitignore`, `.dockerignore`
- Create: `service/test/unit/env.test.ts`

- [x] delete the draft files; keep `LICENSE` (MIT)
- [x] copy the saleor tooling (pnpm 12, Node 26, TypeScript 7, vite-plus lint, vitest 5, zod, dynamodb-toolbox, nock) with name `holded-monei`, version `1.0.0`; drop every Saleor and storefront part (the dependencies of Tasks 6, 8 and 16 are already in `service/package.json`, because those tasks list no `package.json`). The root `typecheck` script covers `service` only; Tasks 14 and 17 add `service/ui` and `e2e`
- [x] `env.ts` (zod): `STAGE`, `PUBLIC_BASE_URL`, `MONEI_CONNECT_URL` (default the public broker), `AWS_REGION`, `DYNAMODB_ENDPOINT?`, `ENCRYPTION_KEY` (only with `STAGE=local`), `PORT`, `HOLDED_API_URL` (default `https://api.holded.com`, overridable only with `STAGE=local`)
- [x] `entries/http.ts`: `createNodeServer({env, router})` with no table or UI dependency yet (saleor's imports both; Tasks 6 and 16 add them), and a router that answers 404
- [x] `compose.yaml`, `Makefile` (`install`, `dev`, `lint`, `typecheck`, `test` with DynamoDB Local) and `ci.yaml` (lint, typecheck, unit + integration with a DynamoDB Local service, actions pinned by SHA, and a `workflow_call` trigger that declares the e2e secrets `MONEI_TEST_API_KEY` and `HOLDED_E2E_API_KEY`), as in saleor
- [x] write `env.test.ts`: `STAGE=local` without `ENCRYPTION_KEY` is refused; `HOLDED_API_URL` is refused outside `local`; a valid prod env parses
- [x] run `make install lint typecheck test`; they must pass (`make dev` not run: `entries/node.ts` comes in Task 16)

### Task 6: Secrets, storage and locks

**Files:**
- Create: `service/src/crypto/secrets.ts`, `service/src/db/{table,conflicts,locks,connections,connectStates,invoices,payments,bookings}.ts`
- Create: `service/test/unit/secrets.test.ts`, `service/test/integration/{localTable,repositories,locks}.ts|test.ts`

- [x] copy `table.ts`, `conflicts.ts`, `locks.ts`, `crypto/secrets.ts` and the Connect state repository (with `consume` once) from saleor (SSM `/holded-monei/<stage>/encryption-key`); extend `ensureLocalTable` with the `conns` and `due` GSIs; add `deriveKey(purpose)` (HKDF) for the link and session HMAC keys
- [x] `connections.ts`: `create` (connection + `ACCT#` guard in one conditional transaction), `get`, `getByAccount`, `list` (through `conns`), `update` (keys, treasury, webhook id and secret), `setHealth` (conditional on the Holded key ciphertext), `disconnect` (sets `disconnectedAt` and deletes the guard in one transaction), `purgeBatch(connectionId, 500)` (the `CONN` item last)
- [x] `invoices.ts` (`upsertFromWebhook` with owned fields only, `setHoldedRead` (cache and `language`), `setCurrentPayment`, `listRecent`), `payments.ts` (`record`, `get`), `bookings.ts` (`markToBook` that only creates an absent row, `markSkipped` (row absent or not `booked`), `markPosted` (conditional: absent or older than 2 minutes), `markBooked`, `markRetry(nextAttemptAt, {spendAttempt})`, `markFailed(holdedStatus)`, `retry`, `listByState`, `listDue(connectionId, now, limit)`), each setting or removing the `due` key as in Technical Details
- [x] write integration tests (`markToBook` is checked on a `failed` row only: one condition covers every existing row, and `failed` is the state a replay must not re-arm):
  - a second connection for the same MONEI account is refused; after `disconnect` a new connect succeeds and the old connection is still readable; after repeated `purgeBatch` calls over 1,200 items nothing of the connection is left, and the `CONN` item is still there until the last call
  - `upsertFromWebhook` keeps an existing `paymentId` and `language`
  - `setHealth` with an old key ciphertext after a key change writes nothing
  - `markToBook` on a `booked`, `failed` or `skipped` row leaves it as it was; `markSkipped` on a `booked` row leaves it `booked`; `markSkipped` on a `toBook` row sets `skipped`
  - `markPosted` succeeds once; a second claim within 2 minutes fails; a claim after 2 minutes succeeds
  - `listDue` returns a new `toBook` row and only that connection's due rows; `booked`, `failed` and `skipped` rows are not returned
  - copy saleor's lock tests (including "keeps a successor's lock when an earlier worker releases its expired lease")
- [x] write `secrets.test.ts`: decrypting with another key fails; a changed ciphertext fails; ➕ the derived link and session keys of a fixed key are pinned (a changed derivation would break every link already sent)
- [x] run tests; they must pass

### Task 7: Money, link token, session cookie, page language and Holded signature

**Files:**
- Create: `service/src/{money,payLink,session,language}.ts`, `service/src/holded/signature.ts`, ➕ `service/src/crypto/signedValue.ts` (HMAC sign/read shared by the pay token and the session cookie)
- Create: `service/test/unit/{money,payLink,session,language,holdedSignature}.test.ts`

- [x] `money.ts`: `parseHoldedAmount` and `formatHoldedAmount`, as in Technical Details
- [x] `payLink.ts`: `createPayToken({connectionId, invoiceId})` and `readPayToken(token)` (HMAC-SHA256, derived key, base64url, constant-time compare); a malformed token returns `undefined`, never throws
- [x] `session.ts`: `createSessionCookie(connectionId)` returns the `Set-Cookie` value (HttpOnly, Secure, SameSite=Strict, Max-Age 43200); `readSessionCookie(header)` checks the HMAC and `exp`
- [x] `language.ts`: `pickPageLanguage({invoiceLanguage, acceptLanguage})` as in the Pages paragraph (Task 1: Holded returns the code it was given, `en`, `fr`)
- [x] `holded/signature.ts`: `verifiesHoldedSignature({rawBody, header, secret})`: `sha256=` + HMAC-SHA256 of the raw body, keyed with the whole secret string (Task 1; the date is not signed); false for empty, wrong-length or missing-prefix values, never throws
- [x] write unit tests:
  - money: `"121.00"` → 12100; `"1.5"` → 150; `"121"` → 12100; `"-21.00"` → −2100; refused: `"1234,56"`, `"1,234.56"`, `"1.005"`; 12100 → `"121.00"`; plus `payments_pending` of `fixtures/holded/invoice-draft-dot.json` → 123456 and `"-500.00"` of `invoice-overpaid.json` → −50000
  - token: round trip; a changed byte, a truncated token, non-base64 text and a bare `invoiceId` are refused
  - session: round trip; the cookie string has HttpOnly, Secure, SameSite=Strict and Max-Age=43200; an expired cookie and a changed cookie are refused
  - language: invoice `en` with `Accept-Language: fr` → `en`; invoice `de` with `Accept-Language: de-DE, pt;q=0.8` → `pt`; no invoice language and no header → `es`
  - signature: `fixtures/holded/webhooks/signature.json` verifies; a changed body, a missing `sha256=`, an empty header, a wrong-length value, and the HMAC of `<date>.<body>` fail
- [x] run tests; they must pass

### Task 8: MONEI module

**Files:**
- Create: `service/src/monei/{client,userAgent,errors,credentials}.ts`
- Create: `service/test/unit/{userAgent,errors,credentials}.test.ts`, `service/test/integration/moneiClient.test.ts`
- Modify: `service/src/log.ts`

- [x] adapt the saleor `monei/` files: `buildMoneiUserAgent()` returns `MONEI/Holded/<version> (Node v<x>)`; keep the deadline and the error sanitizer; no callback signature code
- [x] ➕ route `log.ts` errors through `sanitizeError` (Task 5 logs only an allowlisted error name)
- [x] expose `createPayment`, `getPayment`, `cancelPayment` (returns `{canceled: true}` or `{refused: status}` for a 4xx), `getAllowed`; a 401 or 403 is a typed `MoneiAuthError`; `credentials.ts` accepts only `pk_test_` and `pk_live_` keys
- [x] write a unit test: the User-Agent for version `1.0.0` on Node `26.1.0` is `MONEI/Holded/1.0.0 (Node v26.1.0)`
- [x] write `nock` integration tests: the User-Agent header reaches MONEI; a 400 keeps its status and message in the sanitized error; a cancel 400 returns `{refused: 400}`; a 401 gives `MoneiAuthError`
- [x] run tests; they must pass
- ➕ Interface (Task 8): `createMoneiClient(key, deadline?)` → `{createPayment, getPayment, cancelPayment, getAllowed}` (`getAllowed` returns `{accountId, livemode}`); `readMoneiKeyMode(key)` → `"test" | "live" | undefined`; `MoneiAuthError {statusCode: 401 | 403, requestId?}`; `readMoneiHttpStatus(error)`. A 401/403 is `MoneiAuthError` on every method, cancel too. `sanitizeError` keeps the MONEI message only for a 400.

### Task 9: Holded client

**Files:**
- Create: `service/src/holded/{client,schemas}.ts`
- Create: `service/test/integration/holdedClient.test.ts`
- ➕ Create: `service/test/fixtures/holded/{webhooks-list,webhook-get,webhook-not-found,contact,error-invalid-key}.json`, `service/test/fixtures/holded/{treasury-accounts,rate-limit-month,rate-limit-minute}.spec.json`
- ➕ Modify: `service/src/deadline.ts`, `service/src/monei/errors.ts`, `service/test/unit/errors.test.ts`, `docs/holded-api-findings.md`

- [x] `createHoldedClient({apiKey, baseUrl, userAgent})` with `getInvoice` (with `payments_detail`), `getContact`, `createInvoicePayment` (ignore its `{status}` body), `listWebhooks` (all pages), `getWebhook`, `createWebhook`, `enableWebhook`, `deleteWebhook`, `listTreasuries`. Every request sends Bearer auth, `X-Number-Format: dot`, `X-Decimals: 2`, the User-Agent and a 12 s timeout capped by the request deadline
- [x] ➕ `deadline.ts` (copied from saleor in Task 5) caps every call at 8 s: give `createSignal` a per-call cap, so Holded calls get 12 s and MONEI calls keep 8 s
- [x] `schemas.ts`: zod schemas for the fields we read, built from the Task 1 fixtures. `HoldedError {status, kind, retryAt?}`: `monthLimit` (429 `month`; `retryAt` from `X-RateLimit-Reset`), `retryable` (every other 429, 5xx, timeout), `unauthorized` (401), `refused` (every other 4xx). A 403 keeps the scope from `detail` (`Insufficient permissions: <scope> required.`, Task 1). ⚠️ No real reply exists for `GET /webhooks`, `GET /webhooks/{id}`, `GET /contacts/{id}`, a non-empty treasury list or a 429 (Task 1 keys had no read level there): use the spec example, saved as a fixture whose name ends in `.spec.json`, and replace it when a key with Full exists. ➕ Done with the Full e2e key (12 calls): `webhooks-list.json`, `webhook-get.json`, `webhook-not-found.json`, `contact.json` are real; only `treasury-accounts.spec.json` (the trial has no treasury) and `rate-limit-{month,minute}.spec.json` (from https://www.holded.com/developers/rate-limiting) stay spec examples
- [x] write `nock` integration tests:
  - `getInvoice` sends the number headers and the User-Agent, and parses `invoice-partial.json` to minor units, `language` and `payments_detail`
  - kinds: 429 `month` → `monthLimit` with `retryAt` from the reset; 429 `minute` → `retryable`; a delayed reply → `retryable`; 401 → `unauthorized`; 422 → `refused`
  - `listWebhooks` follows `cursor` until `has_more` is false
  - `createInvoicePayment` sends `amount: "121.00"`, `currency: "EUR"` and the description; with no treasury it leaves `treasury_id` out
- [x] run tests; they must pass
- [x] ➕ (Task 8) `log.ts` logs every error through `monei/errors.ts` `sanitizeError`, which knows only MONEI errors: add a `HoldedError` branch (`status`, `kind`, `retryAt`; never the body or headers), else a Holded failure logs as `{"name":"Error"}`
- ➕ Interface (Task 9): `createHoldedClient({apiKey, baseUrl, userAgent, deadline})` (review fix: `deadline` is required, as for `createMoneiClient` and `verifyMoneiKey`) (one client per request; `baseUrl` = `env.HOLDED_API_URL`, `userAgent` = `buildMoneiUserAgent()`) → `getInvoice(id)` → `{id, documentNumber?, contactId?, currency, language?, status (text), draft, pendingAmount (cents), payments: [{id, amount (cents)}]}` (`payments` = `payments_detail`); `getContact(id)` → `{name?, email?}`; `createInvoicePayment(invoiceId, {amount (cents), date, description, treasuryId?})` (currency `EUR`); `listWebhooks()` (all pages) and `getWebhook(id)` → `{id, url, enabled, disabledAt? (ms)}` (review fix: `events` and `disabledReason` had no reader); `createWebhook(url)` → `{id, secret}` (subscribes the four invoice events); `enableWebhook(id)`; `deleteWebhook(id)`; `listTreasuries()` → `[{id, name}]`. Every failure is `HoldedError {status?, kind, retryAt? (ms), scope? (403), event? (409)}` from `holded/schemas.ts`; a 404 is `kind: "refused", status: 404`. A 2xx whose body is not JSON or fails the schema or `parseHoldedAmount` is `HoldedError {status, kind: "retryable"}` (review fix: the routes answered a bare 500); a list whose cursor does not move throws a `TypeError`. A month 429 reset that is not in the future gives no `retryAt` (the booking waits 6 h). `deadline.createSignal(maxCallMs)` takes a per-call cap (Holded 12 s, MONEI default 8 s). ⚠️ A made-up Bearer key gets 401 `detail: "Invalid API token format."` (`error-invalid-key.json`); a revoked real key was not tried (UI only), so Tasks 12 and 14 rely on `unauthorized` for it unproven.

### Task 10: Manual connect, session and connection API

**Files:**
- Create: `service/src/handlers/{session,connection,treasuries}.ts`, `service/src/connection/{holdedChecks,create,health}.ts`, `service/src/http/writeGuard.ts`, ➕ `service/src/handlers/context.ts` (shared request context), `service/src/http/respond.ts` (JSON replies, body read, upstream failure answer)
- Modify: `service/src/entries/router.ts`, ➕ `service/src/session.ts` (sign-out cookie), `service/src/monei/credentials.ts` (shared MONEI key check), `service/test/unit/session.test.ts`
- Create: `service/test/integration/{session,connection-api,auth,write-guard}.test.ts`, ➕ `service/test/integration/apiServer.ts` (server, table and nock helpers), `service/test/integration/credentials.test.ts` (replaces `test/unit/credentials.test.ts`: `readMoneiKeyMode` is no longer exported, its rows go through `verifyMoneiKey`), `service/test/unit/respond.test.ts` (a MONEI deadline abort answers 502)

- ➕ Task 7: `createSessions(secrets)` returns `createSessionCookie` and `readSessionCookie(cookieHeader)` (returns the `connectionId` or `undefined`); the cookie is `__Host-holded-session` with `Path=/`. Sign out needs its own expiring `Set-Cookie`.

- [x] `writeGuard.ts`, for the routes listed in the Write guard paragraph
- [x] `holdedChecks.ts` (probes and the webhook rule, with an optional connection to exclude), `create.ts` (connection creation, shared with Task 15) and `health.ts` (the webhook recreate; ⚠️ the daily health check moved to Task 14, which is its only caller and has its tests)
- [x] `POST /api/connection` (manual connect), `POST|DELETE /api/session`, `GET|PUT|DELETE /api/connection` (soft disconnect), `POST /api/connection/webhook`, `GET /api/treasuries`, as in the Solution Overview
- [x] write integration tests:
  - `auth.test.ts`: one `.each` over every session route registered so far answers 401 without a session (later tasks add theirs); a valid cookie of a disconnected connection gets 401 on `GET` and `PUT /api/connection`
  - `write-guard.test.ts` on `POST /api/session`, every bypass form once: a wrong Origin, `<PUBLIC_BASE_URL>.evil.test`, no Origin and `Origin: null` → 403; the exact Origin passes. Then one `.each` wiring row per other guarded route (wrong Origin → 403)
  - manual connect: creates the connection, the guard and the webhook, and returns a working session cookie (`GET /api/connection` → 200); a `mk_` key is refused; a Holded key that fails a read or the write probe is refused with the scope named; a MONEI account that is already connected is refused with the "already connected" message and no webhook is created; ours for another active connection refuses; one with our URL for a disconnected or unknown connection is deleted; webhooks to a foreign URL, to `<host>.evil.test` and to our host with another path are left alone; a Holded 409 (`webhook-conflict.json`) and 422 keep the connection with `health.webhook: missing`, sign the merchant in and show the reason (for the 409, the event named in the message)
  - session: a Holded key whose webhook list holds ours gives a cookie for that connection; a key whose list holds only a webhook of a disconnected or purged connection gets 401; a key of another Holded account whose webhook has our URL with the victim's `connectionId` but another `id` gets 401; a MONEI key that `getAllowed` refuses gets 401 and no `Set-Cookie`; a `pk_test_` key that MONEI reports live is refused; a valid MONEI key signs in and leaves the stored key unchanged
  - `PUT /api/connection`: a `moneiKey` of the same account replaces the stored key; one of another account is refused; a Holded key that cannot see our webhook is refused; with the webhook missing, a key that reads our newest invoice is accepted and one that gets 404 on it is refused; an accepted Holded key keeps `connectionId` and `webhookId` (an earlier pay token still resolves) and sets `health.holdedKey: ok`
  - `GET /api/connection`: the response holds neither key, nor `webhookSecret`, nor any ciphertext (copy saleor "keeps the full key and ciphertext out of the configuration list"); a `getAllowed` 401 shows the MONEI key warning; `GET /api/treasuries` returns the fixture's accounts
  - recreate: on a connection with `health.webhook: missing`, `POST /api/connection/webhook` deletes a webhook with our URL and a wrong `id`, creates one to the same `connectionId`, stores the new id, sets `webhook: ok`, and the earlier pay token still resolves
  - disconnect: makes no MONEI call; sets `disconnectedAt` and frees the account (a new connect succeeds); a webhook DELETE 503 still disconnects
  - ➕ recreate when the connection's own webhook (URL and stored `id`) is already there creates none (else Holded answers 409 for our own webhook); sign out sends the expiring cookie
- [x] run tests; they must pass
- ➕ (Task 9) the 409 event comes from `HoldedError.event` (the client drops the body); a 403 scope from `HoldedError.scope`. Holded refuses a webhook URL that is not public (422, also a `.test` host), so tests nock it and e2e needs the tunnel
- ➕ (Task 8) the manual connect, `POST /api/session {moneiKey}` and `PUT /api/connection {moneiKey}` share one function: `readMoneiKeyMode` (refuse `undefined`), then `createMoneiClient(key).getAllowed()`, then check that `livemode` matches the prefix mode (saleor `manualCredential.ts`)
- ➕ Interface (Task 10): `createRouter({env, table})` (Task 16 entries call it); routes are a path → method map in `router.ts`, each `requireSameOrigin(handler)` (write guard, checked before the body and the session) or `allowAnyOrigin(handler)`; `requireSession(handler)` gives `(request, ctx, connection)` and answers 401 for a missing session or a disconnected connection. `AppContext` (`handlers/context.ts`): `{env, secrets, connections, invoices, sessions, openHolded(apiKey, deadline)}`; `createRequestDeadline()` = 25 s. `http/respond.ts`: `respondJson`, `respondNoContent`, `fail`, `readBody`, `failUpstream(event, ids, error)` (Holded `retryable`/`monthLimit` → 503, other `HoldedError` → 502, MONEI → 502, else rethrow). `monei/credentials.ts` `verifyMoneiKey(key, deadline?)` → `{accountId, mode}` or `{error}` (a refused key; outages throw). `connection/holdedChecks.ts`: `checkHoldedKey(holded, ctx, {excludeConnectionId?})` → `{error}` or `undefined`; `listOurWebhooks` → `[{webhookId, connectionId, isActive}]`; `clearStaleWebhooks(holded, ctx, connectionId?)`; `readKeyRefusal(error)`; `buildWebhookUrl(publicBaseUrl, connectionId)`. `connection/health.ts` `setUpWebhook(connectionId, holded, ctx)` → `{error?}`, never throws. `connection/create.ts` `createConnection(fields, holded, ctx)` → `{alreadyConnected: true}` or `{connectionId, webhookError?}`. `sessions.buildSignOutCookie()`. Tests: `useApiServer()` in `test/integration/apiServer.ts` (server, table, `call`, `seedConnection`, `buildCookie`) and nock helpers (`holded(key)`, `mockProbes`, `mockWebhookList`, `mockAllowed`).

### Task 11: Holded webhook route

**Files:**
- Create: `service/src/handlers/holdedWebhook.ts`
- Modify: `service/src/entries/router.ts`
- Create: `service/test/integration/holded-webhook.test.ts`
- ➕ Modify: `service/src/db/invoices.ts` (`dropHoldedRead`), `service/src/handlers/context.ts` (`locks`), `service/test/integration/apiServer.ts` (`call` sends a raw signed body and extra headers), `vite.config.ts` (`testTimeout` 20 s)

- [x] `POST /api/webhooks/holded/{connectionId}`: unknown or disconnected connection → 404; bad signature → 401; the approve upsert (Invoice rows paragraph, no Holded call); the stale-payment cancel (Invoice changes paragraph). A replay is harmless
- [x] write integration tests:
  - `webhooks/invoice-approve.json` creates one invoice row with `documentNumber` `SPK-2026-001` and no `language` (the body says `null`; `invoice-update-approved.json` says `es` for an `en` invoice) and makes no Holded call; `invoice.update` before `invoice.approve` changes nothing; an approved-at-creation `invoice.create` (built from `invoice-create-draft.json` with `isDraft: false` and a `documentNumber`, re-signed in the test; Task 1 could not record one) does too; a draft `invoice.create` writes no row
  - stale cancel: a new pending amount cancels the PENDING payment; the same amount leaves it; a cancelled invoice cancels it; a re-read 404 cancels it; a cancel 400 with the payment still PENDING answers 200; an invoice without a current payment makes no Holded call
  - a held lock and a Holded 503 on the re-read both answer 503
  - a bad signature gets 401 and writes nothing; a disconnected connection gets 404
  - ➕ the draft `invoice.create` row is the real fixture re-signed with a `documentNumber` (the real draft has none, so it could not fail on a missing draft check); a SUCCEEDED current payment (the update our own booking fires) answers 200 with no Holded call while the invoice lock is held; a Holded 401 on the re-read answers 200 and leaves the payment; an update on a row with no current payment drops its cached Holded read
- [x] run tests; they must pass
- ➕ Interface (Task 11): router routes are a `[pattern, methods]` list; a `:name` segment matches one non-empty segment and reaches the handler as its third argument `param` (`(request, ctx, param)`; empty for a fixed path). `requireSession` does not pass `param` on yet: Task 12's retry route must extend it. `AppContext.locks` = `createLocks(table)`. `invoices.dropHoldedRead(connectionId, invoiceId)` removes the `holded` cache of an existing row. The route answers 200 to every event it does not need again (unknown event, unreadable signed body, invoice row absent, payment not PENDING, Holded 4xx other than 404, MONEI 401/403 (critical log), refused cancel), 401 for a bad signature or a connection without `webhookSecret`, 404 for an unknown or disconnected connection, 503 for a held lock, a Holded `retryable`/`monthLimit` re-read and any other failure (also a deterministic one, such as a Holded 2xx that fails the schema; logged at error level). The invoice lock is taken only after the MONEI read shows the current payment PENDING (the update our own booking fires arrives while the booking holds the lock). ➕ (Task 13) Also with no current payment or a FAILED/CANCELED/EXPIRED one (held → 503), and the row is read again under the lock (another current payment → 503); see the Invoice changes paragraph.

### Task 12: Booking and MONEI callback

**Files:**
- Create: `service/src/booking/{book,madridDate}.ts`, `service/src/handlers/{moneiCallback,bookings}.ts`
- Modify: `service/src/entries/router.ts`
- Create: `service/test/unit/madridDate.test.ts`, `service/test/integration/{callback,booking}.test.ts`
- ➕ Modify: `compose.yaml` and `Makefile` (`make test` uses an in-memory `dynamodb-test`, as CI; the disk-backed dev table stalled route tests past 20 s during the 1,200-item purge test), `service/test/integration/apiServer.ts` (allows `dynamodb-test`), `service/src/handlers/{context,session}.ts` (`payments` and `bookings` in `AppContext`; `requireSession` passes `param` on), `service/src/db/bookings.ts` (exports `QUIET_PERIOD_MS`), `service/test/integration/{auth,write-guard}.test.ts`; ➕ Create: `service/test/integration/paidInvoice.ts` (seeded paid invoice, payment and nock helpers, frozen `Date`)

- ➕ `bookings.markPosted` claims only a `toBook` row: `bookPayment` on a missing row calls `markToBook` first. `paidAt` is stored in epoch ms (Task 6): write MONEI's Unix seconds × 1000 and pass `paidAt / 1000` to `toMadridDate`. Locks are `locks.take(connectionId, invoiceId)`.
- [x] `madridDate.ts` `toMadridDate(unixSeconds)`; `book.ts` `bookPayment` (caller holds the lock), as in the Solution Overview: find an earlier POST by the invoice's `payments_detail` ids against `knownPaymentIds` (Task 1: no searchable description)
- [x] `POST /api/callbacks/monei/{connectionId}` and `POST /api/bookings/{paymentId}/retry` (session), as in the Solution Overview
- [x] write unit tests: `toMadridDate(1796945400)` (2026-12-10T23:30:00Z) is `2026-12-11`; `toMadridDate(1783722600)` (2026-07-10T22:30:00Z) is `2026-07-11`
- [x] write `nock` integration tests:
  - the booking POST has the connection's `treasury_id` and the Madrid date of `paidAt`: for a SUCCEEDED payment whose `createdAt` and `updatedAt` fall on different days, the `updatedAt` day; for a payment first seen as PAID_OUT, the `createdAt` day
  - the same callback twice gives one Holded POST
  - a replayed callback for a payment whose booking is `failed` leaves it `failed` and makes no Holded call
  - a callback body that says SUCCEEDED while the fetch says PENDING writes no `toBook` row
  - callback while the invoice lock is held: 200, a `toBook` row exists, and a later `bookPayment` makes one Holded POST
  - a failed marker write answers 500
  - lost response in test mode: Holded stores the payment but the response times out; a retry after 2 minutes finds a new `payments_detail` id with the booking amount, stores it as `holdedPaymentId` and makes no second POST; a retry before 2 minutes makes no Holded call
  - ➕ a new `payments_detail` id with another amount does not count as the booking: the retry POSTs once
  - lost POST: the POST times out and Holded never stored it; a retry after 2 minutes finds only the `knownPaymentIds` and POSTs once
  - an unknown payment id (no `PAY#` row) gets 401 with no MONEI fetch
  - a replayed callback for a `toBook` row that is not yet due makes no Holded call
  - a MONEI 401 on a disconnected connection logs at warning level, not critical
  - ignored with 204 and no booking: a fetch 404; a payment whose `accountId` differs; a payment whose `orderId` names no invoice row of this connection; an unknown `connectionId` (no MONEI fetch)
  - a MONEI fetch 500 or 401 answers 502
  - a callback for a replaced payment (A, after B was created) is still booked
  - a `PARTIALLY_REFUNDED` payment of 12100 with 2100 refunded books `"121.00"`
  - through the callback route: a Holded `retryable` failure answers 200 and keeps `toBook` with `nextAttemptAt` 15 minutes later; a month 429 keeps `toBook` until the reset without spending an attempt; a Holded 401 keeps `toBook` 6 h without spending an attempt and sets `health.holdedKey: invalid`, and a later successful booking sets it back to `ok`; the 20th retryable failure sets `failed` and logs at critical level; a 403 sets `failed` at once, and the retry route sets `toBook` again
  - `bookPayment` on a `failed` row makes no Holded call
  - a `toBook` row (left by a Holded 429) whose payment is then refunded becomes `skipped` with no Holded POST
  - a callback for a disconnected connection is still booked
- [x] add the retry route to `auth.test.ts` and `write-guard.test.ts`
- [x] run tests; they must pass
- ➕ Interface (Task 12): `bookPayment(ctx, {connection, paymentId, fields?, deadline})` (`booking/book.ts`; caller holds `locks.take(connectionId, invoiceId)`) creates a missing row from `fields` (`markToBook`), then runs only on a `toBook` row whose `nextAttemptAt` is due: the due rule lives here, so callers (callback, Task 13 `book`, Task 14 sweep) just call it. It returns nothing; a Holded or MONEI failure stays in the row (only a failed row write throws). Errors that are not a Holded answer (a 2xx that fails the schema, the MONEI read in step 3) follow the `retryable` backoff and end in `failed`; a MONEI 401/403 there logs critical for an active connection, warning for a disconnected one. A booked row (POST or found earlier POST) sets `health.holdedKey: ok` through `setHealth` with the key ciphertext the booking used. `readBookingFields(payment)` → `BookingFields` or `undefined` (not a paid status, or no `orderId`); `paidAt` falls back to `createdAt`, then now; `method` = `paymentMethod.method` or `""` (the description then has no ` · <method>`). Callback answers: 204 unknown connection, fetch 404, mismatch (id, account, mode, `orderId` without an invoice row) or unpaid status; 401 bad body or no `PAY#` row; 502 any other fetch failure (critical for a MONEI 401/403 on an active connection, else warning); 500 (thrown, entry logs critical) for a failed marker write; 200 after the marker. `POST /api/bookings/:paymentId/retry` answers 204, or 409 for a row that is not `failed`; it serves only the session's own connection.

### Task 13: Pay decision, pay page and pay route

**Files:**
- Create: `service/src/pay/{decide,pages,messages}.ts`, `service/src/handlers/pay.ts`
- Modify: `service/src/entries/router.ts`
- Create: `service/test/unit/decidePayAction.test.ts`, `service/test/integration/pay.test.ts`
- ➕ Modify: `service/src/handlers/holdedWebhook.ts` (shared `isPayableAt`, lock rule below), `service/test/integration/holded-webhook.test.ts`, `service/src/handlers/context.ts` (`payLinks`), `service/src/booking/book.ts` (paid statuses from `pay/decide.ts`), `service/test/integration/apiServer.ts` (`call` uses `redirect: "manual"`)

- ➕ Task 7: `createPayLinks(secrets)` returns `createPayToken` and `readPayToken`; `pickPageLanguage` returns the `PageLanguage` type.
- ➕ (Task 11) `invoice.update` and `invoice.delete` drop the invoice row's `holded` cache (`invoices.dropHoldedRead`), and the webhook re-read refreshes it (`setHoldedRead`): without that, a POST within 5 minutes of an amount change would create a payment at the old amount. `handlers/holdedWebhook.ts` has a local `isPayableAt(invoice, amount)` (not draft, not `cancelled`/`completed`, EUR, pending = amount); move it into `pay/decide.ts` and share it so the two rules cannot drift. The pay route registers `/api/pay/:token` in the router list (Task 11 interface).
- ➕ (Task 11, resolved in Task 13) an `invoice.update` that lands while a pay POST is between its Holded read and `setCurrentPayment` used to cancel nothing. Now, with no current payment or a FAILED/CANCELED/EXPIRED one, the webhook takes the invoice lock: held → 503, and Holded's redelivery finds the new payment and cancels it on an amount change. After taking the lock it re-reads the row and answers 503 when the current payment changed (a POST that finished between the row read and the lock). A paid payment answers 200 before any lock, so the booking's own update never waits. The pay POST reads the invoice row and its cache only after it holds the lock. Regression tests in `holded-webhook.test.ts` (3 failed on the old handler).

- ➕ (Task 12) the `book` action calls `bookPayment(ctx, {connection, paymentId, fields: readBookingFields(payment), deadline})` under the invoice lock it already holds; `bookPayment` applies the due rule itself, but `decidePayAction` still needs it to choose `book` or `paid` (`booking.state === "toBook"` and `nextAttemptAt <= now`).

- [x] `decide.ts`: `decidePayAction({invoice?, payment, booking, now})` (`invoice` from Holded or from the invoice row cache) returns the actions in the Solution Overview, in the stated order
- [x] `messages.ts` (texts in `es`, `ca`, `en`, `fr`, `pt`) and `pages.ts` (escaped pages: the pay page with a "Pagar" button (POST), "Nada pendiente", "Contacta con el comercio", "Pago en curso", "Enlace no válido", "Gracias", "No disponible")
- [x] `GET` and `POST /api/pay/{token}`, as in the Solution Overview (steps 1–7, return URLs)
- [x] write unit tests for `decidePayAction`, one case per branch: SUCCEEDED, PAID_OUT and PARTIALLY_REFUNDED not booked (→ `book`); SUCCEEDED not booked on a completed invoice (→ `book`, order check); SUCCEEDED with a `failed` booking and with a `toBook` row not yet due (→ `paid`); REFUNDED not booked with an amount pending (→ `contactMerchant`); draft; cancelled with a PENDING payment (→ `cancelOnly`); pending 0; non-EUR (→ `contactMerchant`); no payment; PENDING same amount (→ `reuse`); PENDING same amount from a 4-minute-old cache (→ `reuse`; ➕ not a unit row: cache age is not an input of `decidePayAction`, the integration test "reuses the PENDING payment within 5 minutes" covers it); PENDING other amount (→ `replace`); PENDING_PROCESSING; FAILED, CANCELED and EXPIRED (→ `create`); SUCCEEDED booked with an amount still pending (→ `contactMerchant`)
- [x] write `nock` integration tests (➕ Task 9: the contact reply `contact.json` is real):
  - GET makes no MONEI or Holded call, and renders in the invoice row's language once a POST has stored it (`en`: "Pay"); before any POST, an `en` invoice renders in the `Accept-Language` choice; a bad token renders "Enlace no válido" in the `Accept-Language` choice (`fr`)
  - the POST is a real HTML form (`application/x-www-form-urlencoded`, no Origin)
  - first POST on an `en` invoice reads the contact, writes a `PAY#` row and creates one payment with `orderId` = invoice id, `autoRecover: false`, amount 12100, description `Invoice <number>`, `callbackUrl` with the connection id, and `completeUrl`/`failUrl`/`cancelUrl` built from the token; the redirect is `redirectUrl` with `locale=en`, and a `redirectUrl` that already has a query keeps it
  - a contact with an invalid email is created without `customer.email`; a name that fails the XSS check, without `customer.name`
  - a second POST within 5 minutes reuses the PENDING payment with no Holded call and no create, and its redirect also has `locale`; a POST after a FAILED payment within 5 minutes creates a new payment from the cached amount with no Holded call; a POST after 5 minutes reads Holded once and refreshes the cache
  - a SUCCEEDED payment with a `failed` booking shows "Gracias" with no Holded call
  - after the amount changes, the old payment is cancelled before the create
  - a cancel 400 with the payment still PENDING shows "Pago en curso" and makes no create; a cancel 400 with the payment now EXPIRED creates a new one
  - a create 400 for a duplicate `orderId` shows "Contacta con el comercio"; a create 400 with another message shows "No disponible"
  - a MONEI 401 shows "No disponible"; a Holded 503 shows "No disponible"; a Holded 404 cancels the PENDING payment and shows "Nada pendiente"
  - two parallel POSTs give one create
  - a SUCCEEDED, unbooked payment gives one Holded POST, then "Gracias"
  - `return=1` with a SUCCEEDED, unbooked payment books it once and shows "Gracias"; with a `failed` booking shows "Gracias" with no Holded call; with PENDING_PROCESSING shows "Pago en curso" with no Holded call; on a disconnected connection with a SUCCEEDED payment shows "Gracias"
  - a disconnected connection's POST shows "Enlace no válido" and creates nothing
  - a `documentNumber` with `<script>` is escaped on the pay page
- [x] run tests; they must pass
- ➕ Interface (Task 13): `AppContext.payLinks` = `createPayLinks(secrets)` (Task 14 Copy link uses `createPayToken`). `pay/decide.ts`: `decidePayAction({invoice, payment?, booking?, now})` (invoice required), `decidePaidAction({payment?, booking?, now})` → `"book" | "paid" | undefined` (needs no invoice; the handler calls it first to skip the Holded read), `isPayableAt(invoice, amount)` (shared with the webhook), `isPaidStatus(status)` (shared with `booking/book.ts`), `isFinishedUnpaid(status)` (FAILED, CANCELED, EXPIRED). Pages: `invalid` answers 404, `unavailable` 503, the rest 200; a redirect to MONEI is 303. CSP `form-action 'self' https:` (browsers apply it to the 303 after the form POST, and the MONEI page may be on a merchant custom domain). A create from the cached read sends no `customer` (the cache has no contact id). A PENDING payment with no `nextAction.redirectUrl`, or with type `COMPLETE`, shows "Pago en curso". A create 400 "has already been paid/authorized" → "Contacta con el comercio", "is pending processing" → "Pago en curso".

### Task 14: Sweep, config UI and invoices API

**Files:**
- Create: `service/src/handlers/{sweep,invoices}.ts`, `service/ui/{index.html,main.tsx,style.css,vite.config.ts,tsconfig.json}`
- Modify: `service/src/entries/router.ts`, `service/package.json` (UI dependencies), `pnpm-lock.yaml`, `package.json` (typecheck adds `service/ui`)
- Create: `service/test/integration/{sweep,invoices-api}.test.ts`
- ➕ Modify: `service/src/connection/health.ts` (daily check), `service/src/db/bookings.ts` and `service/src/booking/book.ts` (`waitingFor` marker), `service/src/handlers/bookings.ts` (Previous connection Retry), `service/src/handlers/pay.ts` (exports `buildPayUrl`), `service/test/integration/{auth,callback}.test.ts`

- ➕ (Task 10) the daily health check is not written yet: add it to `service/src/connection/health.ts` (`getWebhook(webhookId)`: disabled → enable and keep `disabledAt`; 404 → `missing`; 401 → `holdedKey: invalid`; 200 → both `ok`; every write through `connections.setHealth` with the ciphertext the check used). `setUpWebhook` there is the Recreate step.
- ➕ (Task 12) the sweep calls `bookPayment(ctx, {connection, paymentId, deadline})` under `locks.take(connectionId, invoiceId)` for each due row (no `fields`: the row exists). `POST /api/bookings/:paymentId/retry` serves only the session's own connection: extend it (for example a `connectionId` in the body, accepted only for a disconnected connection with the same `moneiAccountId`) for the "Previous connection" Retry test.

- [x] `runSweep(now)`, as in the Solution Overview (due bookings per connection, daily health, purges)
- [x] UI (saleor style): sign in (Holded key, or MONEI key); new connection (Holded key, Live or Test, then Connect with MONEI, or "use an API key"); treasury picker; MONEI key replace; test-mode banner; warnings for the MONEI key check, `health.webhook` (disabled, missing with "Recreate webhook") and `health.holdedKey`; invoices list with Copy link and booking state ("waiting for the Holded quota reset" on such rows); "Needs attention" with Retry for `failed`; "Previous connection" bookings with their purge date; Disconnect (shows the unbooked list first, then the revoke-key hint). Until Task 15 the Connect buttons are hidden
- [x] `GET /api/invoices`: our rows only, no MONEI or Holded call
- [x] write integration tests:
  - sweep: a due `toBook` row is booked; a row not yet due is skipped; connection B's due row is booked while connection A has 30 due rows; a disconnected connection's due row is still booked; a connection checked less than a day ago makes no webhook call; a disabled webhook is enabled; a webhook 404 sets `health.webhook: missing`; a 401 sets `health.holdedKey: invalid`; a 200 on a connection marked `invalid` and `missing` sets both back to `ok`; disconnected 29 days ago → not purged; 31 days with no unbooked rows → purged; 31 days with a `failed` booking → not purged; 91 days with a `failed` booking → purged
  - invoices: another connection's invoices never appear; `failed` bookings are listed with `holdedStatus`; a disconnected connection's `failed` booking of the same MONEI account appears under "Previous connection" and its Retry works
- [x] add `GET /api/invoices` to `auth.test.ts`
- [x] run tests; they must pass
- ➕ Interface (Task 14): `runSweep(ctx)` (`handlers/sweep.ts`; reads `Date.now()` once; `ctx` = `createAppContext(env, table)`) books due rows per connection (connections in parallel, rows in sequence, one 25 s request deadline per row, inside the 30 s lock lease), then the daily health check (`connection/health.ts` `checkWebhookHealth(connection, holded, ctx)`; no call without a `webhookId`), then one `purgeBatch(500)` per eligible disconnected connection; a failure of one row or connection is logged and never stops the rest. `GET /api/invoices` → `{invoices: [{invoiceId, documentNumber, approvedAt, payUrl, booking?}], unbooked: [booking], previous: [{connectionId, disconnectedAt, purgeBy, bookings}]}` (booking = `{paymentId, invoiceId, state, amount, paidAt, holdedStatus?, waitingFor?, nextAttemptAt?}`; `purgeBy` = disconnect + 90 days, the latest purge date). `POST /api/bookings/:paymentId/retry` takes an optional body `{connectionId}`: another connection is accepted only when it is disconnected and has the session's `moneiAccountId`, else 404. UI: plain React 19 + vite 8.4.0 (no Macaw or AppBridge: not in a Saleor dashboard); `pnpm --filter @monei/holded-service build:ui` writes `service/ui/dist` (gitignored), which Task 16 serves (`serveConfigUi`) and syncs to S3. Limits: an invoice row shows only the booking of its current `paymentId` (a booked replaced payment does not show on its invoice); `GET /api/invoices` reads every connection through `connections.list` for the Previous connection list (fine for v1 volumes). The UI was type-checked and built, not run in a browser (e2e in Task 18).
- ➕ (Task 16) the sweep function's Lambda timeout must cover 20 rows × 25 s per connection (connections run in parallel), plus the health check and one purge batch

### Task 15: Connect with MONEI

**Preconditions:** a `@monei-js/node-sdk` release with the `holded` client (Task 4) is published. Exec stops here when it is missing and goes on with Task 16; this task resumes once the release exists. v1 does not ship without it (Task 21).

**Files:**
- Create: `service/src/connect/{callback,messages,page,service,start}.ts` (adapted from saleor, without `begin.ts`)
- Modify: `service/src/entries/router.ts`, `service/package.json`, `pnpm-lock.yaml`, `service/ui/main.tsx` (show the Connect buttons)
- ➕ (Task 14) `service/ui/main.tsx` has no Connect buttons yet: add Live/Test and "Connect with MONEI" to the `SignedOut` "New connection" panel (where the comment marks it) and "Reconnect with MONEI" to the `Dashboard` Settings panel; `POST /api/connect/start` returns the broker URL and the UI navigates to it
- Create: `service/test/integration/connect.test.ts`

- [x] `POST /api/connect/start`, as in the Connect flow: Holded checks for a new connection, Connect state with `mode` and `holdedKey` or `connectionId`, the nonce cookie on this response, the broker URL in the body
- ➕ (Task 10) `createConnection(fields, holded, ctx)` has no deadline rule yet: add the 6 s rule there (skip `setUpWebhook` when `deadline.remainingMs` < 6000 and return a `webhookError`), passing the callback's `Deadline`; refuse an already connected account with the same text as the manual connect ("This MONEI account is already connected. Sign in instead."); register the routes with `requireSameOrigin` / `allowAnyOrigin` in `router.ts`.
- [x] `GET /api/connect/callback`, as in the Connect flow: nonce, consume once, exchange, the chosen mode's offer only, new connection through `connection/create.ts` or Reconnect through `STATE#.connectionId`, the 20 s exchange limit and the 6 s webhook rule
- [x] write integration tests, copying the saleor `connect.test.ts` cases that apply (expired state, reused state, missing or wrong nonce, broker error, "exchanges the code only once when two callbacks arrive concurrently"), plus:
  - start sets `__Host-holded-connect-<state>` with `SameSite=Lax`; two open states (two starts) both finish, each callback using and clearing only its own cookie; a Holded key that fails the checks never reaches the broker; Reconnect start without a session gets 401
  - a callback without the nonce cookie (the state link opened in another browser) is refused and saves nothing
  - new connect with mode `live`: an offer with both modes stores only the live key; an offer with live `not_approved` and a test key shows the `not_approved` page and saves nothing; both refused saves nothing; an already connected MONEI account shows the "already connected" message with the revoke hint and creates no webhook; an exchange that takes ~~18 s~~ 19.5 s (⚠️ 18 s of a 25 s request leaves 7 s, so the webhook step runs; the test advances a faked `performance` clock, and a second row at 18.5 s pins that the webhook is still created) still saves the connection, with `health.webhook: missing` and the Recreate offer
  - Reconnect: the callback request carries only the nonce cookie and still replaces the key of `STATE#.connectionId`; an offer for another `accountId` is refused; a disconnected connection is refused; an offer only for the other mode leaves the key unchanged
- [x] add the Connect start route to `write-guard.test.ts`
- [x] run tests; they must pass
- ➕ Interface (Task 15): `connect/start.ts` `startConnect` takes `{holdedKey, mode}` (new connection) or `{}` (Reconnect: session's connection and its mode); answers `{url}` and sets `__Host-holded-connect-<state>` (`Max-Age=600`, `CONNECT_STATE_LIFETIME_SECONDS` in `db/connectStates.ts`). `connect/service.ts` `completeConnect(ctx, {attempt, code, deadline})` → `{state, status, messages, connectionId?}` (the exchange races a 20 s timer; a late answer is dropped); `readConnectFailure(error)` (ConnectException 502, timeout 504, else 500 logged). `connect/callback.ts` renders `connect/page.ts` (a link to `PUBLIC_BASE_URL/`, no redirect: a redirect from the broker would arrive without the new Strict session cookie on a self-hosted install) and appends two `Set-Cookie` values: the nonce clear and, when signed in, the session. `connection/create.ts` `createConnection(fields, holded, deps, deadline)` skips the webhook step below 6 s left and exports the `alreadyConnected` text. Reconnect relies on `connections.update` being conditional on an active connection (no separate disconnected check). The UI's Connect buttons are in `SignedOut` (Live/Test, "Use a MONEI API key instead") and in Dashboard Settings ("Reconnect with MONEI"). ⚠️ The 20 s exchange limit has no test (it needs a 20 s real wait or a faked `setTimeout`).

### Task 16: Lambda and Node entries, deploy config

**Files:**
- Create: `service/src/entries/{lambda,node,serveConfigUi}.ts`, `service/serverless.yml`, `buildspec.yml`
- Modify: `service/src/entries/http.ts` (serves the built UI), `package.json` (`build:ui`; `dev` builds the UI first, as saleor) (`router.ts` needed no change)
- Create: `service/test/integration/lambda-entry.test.ts`

- [x] the Lambda entry handles API Gateway events and the `sweep` schedule; the Node entry (local dev and e2e) serves the router and the built UI and runs `runSweep` every 15 minutes
- ➕ the GSI attribute names, key format and projection in `serverless.yml` must match `service/src/db/table.ts` (see Technical Details)
- [x] `serverless.yml` (osls), copied from saleor: table with the `conns` and `due` GSIs and TTL; `http`, `connect` (copied from saleor, timeout 40 s; HTTP API still stops the request at 30 s, which the 20 s exchange limit respects) and `sweep` functions; CloudFront with `/api/*` → API; SSM `/holded-monei/<stage>/{domain,certificate-arn,public-base-url,alarm-topic-arn,connect-url}`; saleor's `CriticalAlarm` on `level: critical` logs; saleor's throttle on the MONEI callback route; IAM for the table, `<tableArn>/index/*` and the SSM key only
- [x] `buildspec.yml` as in saleor: lint, typecheck, unit tests, deploy for `STAGE=dev|prod`, UI sync to S3, CloudFront invalidation
- ➕ (Task 15) the Connect callback answers with two `Set-Cookie` headers (nonce clear and session; `response.headers.getSetCookie()`): the Lambda entry must return both (API Gateway v2 `cookies` array), not one joined header; add a `lambda-entry.test.ts` row for it
- ➕ (Task 12) the MONEI callback lets a failed booking-marker write throw and relies on the entry: the Lambda entry must catch it, answer 500 (MONEI retries) and log it through `logUnhandledRequest` (critical for `/api/callbacks/monei/`), as saleor `entries/lambda.ts:41-42`; add a `lambda-entry.test.ts` row for it
- [x] write `lambda-entry.test.ts`: an API Gateway v2 event with a base64 body reaches the Holded webhook route with the raw bytes intact (the signature verifies); a schedule event runs the sweep
- [x] run tests; they must pass
- ➕ Interface (Task 16): `entries/lambda.ts` exports `handler` (API Gateway v2; cookies in from `event.cookies`, out as the `cookies` array; any throw → 500 and `logUnhandledRequest`) and `sweep` (the schedule; `runSweep` on its own context). Functions: `http` (`ANY /api/{proxy+}` and `POST /api/callbacks/{proxy+}` for the throttle, timeout 29 s), `connect` (`ANY /api/connect/{proxy+}`, 40 s, `MONEI_CONNECT_URL`), `sweep` (`rate(15 minutes)`, 600 s: 20 rows × 25 s + health + purge, under the rate; `maximumRetryAttempts: 0`, so an async retry never overlaps the next run). Each has GetItem, Query, PutItem, UpdateItem, DeleteItem on the table and `index/*` (the connection transactions need only these), `sweep` also BatchWriteItem (purge), and the SSM encryption key. A critical metric filter on all three log groups feeds one `CriticalAlarm`. CloudFront has no `CustomErrorResponses` and no response headers policy on `/api/*` (the UI policy's `form-action 'none'` would replace the pay page CSP). `connect-url` is read from SSM for dev only, as saleor (prod uses `https://oauth.monei.com`). `osls package --stage dev` was run locally to check the template (route keys, log group ids, GSIs, timeouts); nothing deployed. `entries/node.ts` runs `runSweep` every 15 minutes and logs a failed run (no unhandled rejection). `lambda-entry.test.ts` uses the stage default table `holded-monei-local` (the `make dev` and e2e table) and empties it, so it refuses to load against `dynamodb-local`: single-file runs need `-e DYNAMODB_ENDPOINT=http://dynamodb-test:8000`.

### Task 17: E2E harness

**Preconditions:** ⚠️ `HOLDED_E2E_API_KEY` has Full levels (Task 1 preconditions). Check: `GET /api/v2/invoices?limit=1` with it answers 200 (a 403 costs no quota). Exec stops here when it answers 403.

**Files:**
- Create: `e2e/{package.json,playwright.config.ts,tsconfig.json,.env.example}`, `e2e/scripts/{compose,start,stop,tunnel,seed,scan-logs}.ts`, `e2e/test/{scan-logs,tunnel}.test.ts`, `e2e/specs/support/*`, `e2e/specs/smoke-remote.spec.ts`, `.github/workflows/e2e.yaml`, ➕ `e2e/scripts/holded.ts` (Holded API helper with a call counter), `e2e/compose.override.yaml` (app log tee, stub broker URL)
- Modify: `compose.yaml`, `Makefile`, `.github/workflows/ci.yaml`, `package.json` (typecheck adds `e2e`), `vite.config.ts` (tests include `e2e/test/**`), `pnpm-lock.yaml`, ➕ `buildspec.yml`

- [x] copy the saleor e2e harness without the Saleor parts: the app in compose, one cloudflared quick tunnel, `make e2e`, `e2e-start`, `e2e-run`, `e2e-stop`, `smoke-remote`, and `smoke-remote.spec.ts` (connect, approve, pay by card, check the Holded collection, disconnect) (➕ the smoke spec is written and type-checked only; its first run is the Task 18 smoke checkbox, about 26 Holded calls)
- ⚠️ Task 7: the session cookie is `__Host-holded-session` with `Secure`, so browsers drop it on plain `http://app.holded.test:3000`. Playwright (and a manual `make dev` sign-in) must use the tunnel's `https` URL as `PUBLIC_BASE_URL`.
- [x] `scan-logs.ts` scans for the MONEI test key, `HOLDED_E2E_API_KEY`, `whsec_` secrets and the tunnel hosts, in logs and trace zips; test: a trace zip that holds the Holded key fails the scan
- [x] `seed.ts` creates a numbering series `E2E-<run id>` and a contact with the placeholder email `e2e+<run id>@example.com`. `stop.ts` deletes what the run created, using Task 1's cleanup finding: the run's payments (`DELETE /api/v2/payments/{id}`, ids from each invoice's `payments_detail`), draft invoices, the contact and the numbering series. Approved invoices cannot be deleted or cancelled (422) and stay in the account; the seed creates the series with `verifactu_excluded: true`. Every run first deletes all webhooks on the dedicated e2e Holded account
- [x] `e2e.yaml`: weekly, `workflow_dispatch`, and `workflow_call` from `ci.yaml`, where a changed-files step skips PRs that touch only `docs/**` and `*.md`; same-repo PRs only; `max-parallel: 1`, a concurrency group; secrets `MONEI_TEST_API_KEY`, `HOLDED_E2E_API_KEY`; the log scan; trace upload on failure
- [x] check that `make e2e-start` and `make e2e-stop` start the stack, open the tunnel, seed and clean up (run 2026-12-11: seed made the series and contact; a draft added by hand was found by `GET /invoices?contact_id=&approval_status=draft` and deleted; afterwards the draft and contact answered 404 and the series was gone from the list; 15 Holded calls in the task)
- [x] ➕ (Task 16) `buildspec.yml` runs `pnpm test service/test/unit` only; add `e2e/test` there once it exists (saleor runs it in CodeBuild)
- ➕ Interface (Task 17): `make e2e` = stop, start, `playwright test`; `e2e-start` checks both keys (MONEI `getAllowed` test mode with card; Holded `GET /invoices?limit=1`), opens the tunnel, writes `e2e/.generated/app.env` (`PUBLIC_BASE_URL` = tunnel origin, so the Secure session cookie works), starts the app with `e2e/compose.override.yaml` (`MONEI_CONNECT_URL=https://connect-broker.test`, log in `e2e/.generated/app.log`), then seeds. The Compose project is the lowercased clone name + `-e2e` (`monei-holded-e2e`), app port 13000. Specs: `readSeed()` (`e2e/scripts/seed.ts`) → `{runId, appUrl, seriesId, contactId}`; `callHolded(method, path, {body?, allowedStatuses?})` (`e2e/scripts/holded.ts`; dot numbers, no key or body in errors); `specs/support/holded.ts` `createApprovedInvoice({price, language})` → `{invoiceId, documentNumber}` and `readInvoice(id)` → `{documentNumber, status, payments: ["121.00"]}`; `specs/support/config-ui.ts` `connectWithApiKeys(page, appUrl)` (keys set by `evaluate`, never `fill`, else the trace holds them and the scan fails), `findPayUrl(page, documentNumber)` (reloads until the webhook row shows), `disconnect(page, appUrl)`; `specs/support/hosted.ts` `payOnHostedPage(page, card, {approve})` (English MONEI page). Cleanup finds every invoice of the run through the run's contact, so specs must use `contactId` and need not record ids. With `E2E_APP_URL` set, start and stop skip the tunnel, the app and `down`, and use `smoke-seed.json`, so `make smoke-remote E2E_APP_URL=<tunnel origin>` can run while the local stack is up; `smoke-remote` stops (cleans up) again after the spec. A failed cleanup keeps the seed file and the next stop retries it. CI: `ci.yaml` `changes` job (same-repo PRs, not dependabot; `gh api .../pulls/<n>/files`) → `e2e` job; ⚠️ the repo secrets do not exist yet (Post-Completion), so the e2e job fails on PRs until then.

### Task 18: E2E specs

**Preconditions:** the Holded account from Task 1 is still active. ⚠️ `HOLDED_E2E_API_KEY` has Full levels (Task 1 preconditions). Check: `GET /api/v2/invoices?limit=1` with it answers 200 (a 403 costs no quota). Exec stops here when it answers 403.

**Files:**
- Create: `e2e/specs/{connect,pay-card,partial-and-change}.spec.ts`

- [x] `connect.spec.ts`: connect with the Holded key and the MONEI test key ("use an API key"); the webhook exists in `GET /api/v2/webhooks`; sign out, sign in with the Holded key; the Connect with MONEI and Reconnect buttons reach a stub broker page (`context.route(...).fulfill`, as saleor `connect.spec.ts`) with the `holded` client and the callback URL; disconnect removes the webhook
- [x] `pay-card.spec.ts` (browser locale `es-ES`, so the English checks fail if the invoice language is ignored): create and approve a 121.00 invoice with language `en` by API; it appears in the UI list; copy its link (➕ the spec reads the row's "Pay link" `href`; the Copy link button was not pressed in a browser: `navigator.clipboard` needs a permission grant, and the href is the same `payUrl`); the first pay page is in Spanish (no Holded read yet, Pages paragraph); press Pagar, then open the link again: the pay page is now in English; press Pay again: the same MONEI payment opens, and the MONEI page is in English; pay with a declined test card (➕ MONEI has no card number that declines; the decline is the "Fail" answer of the 3DS test challenge on `4444444444444406`, which ends FAILED), return to the pay page, press Pay, pay with a successful card; the buyer lands on the English "Thank you" page; Holded shows `status: completed` and one `payments_detail` entry of `121.00`; opening the link again and pressing Pay shows the "nothing pending" page
- [x] `partial-and-change.spec.ts`: open the link and press Pagar (payment A); record 21.00 in Holded by API; payment A becomes CANCELED in MONEI; press Pagar again: the MONEI page shows 100.00; pay with the return navigation blocked (`page.route(...).abort()`, as saleor `completeHostedCardByCallback`); poll Holded until `completed`, which proves booking by callback alone (➕ the spec polls the app's `GET /api/invoices` until the booking is `booked`, then reads Holded once: a Holded poll costs a call per tick)
- [x] run `make e2e`; all specs must pass (⚠️ 2026-12-11: all three passed against one stack, but in two runs: the first `make e2e` passed `partial-and-change` and failed `connect` (assertion too strict: Holded adds `id`, `enabled`, `created_at` to list items) and `pay-card` (the pay pages' CSP blocks the helper's in-page `fetch`); both were spec bugs, fixed, and `make e2e-run E2E_SPEC="specs/connect.spec.ts specs/pay-card.spec.ts"` passed on the same stack. A third full run would have passed the task's 200-call Holded cap; the next CI run is the first single green run; ➕ Task 21 got the first single green run)
- [x] run `make smoke-remote E2E_APP_URL=<tunnel origin>` against the local stack; it must pass (2026-12-11, first run, passed; its own seed cleaned up with 7 calls)
- ➕ (Task 17) `smoke-remote.spec.ts` has never run (written and type-checked only): this checkbox is its first run; selectors on the MONEI hosted page (`monei_card_input` iframe, "Name on Card", Pay, Complete) are copied from saleor and unproven here
- ➕ (Task 17) every seed and cleanup deletes the connector webhooks that earlier runs left on the e2e Holded account (review fix: only `/api/webhooks/holded/` on a quick tunnel host, `e2e/scripts/webhooks.ts`; the smoke spec disconnects, which deletes its webhook), and a MONEI account has one active connection: each spec must disconnect at its end, or the next connect (and the smoke connect) is refused with "already connected". Cleanup's payment delete path and a webhook purge with a non-empty list have not run yet (the Task 17 run had neither)
- ➕ Results (2026-12-11): no app bug found. The MONEI hosted-page selectors work (`monei_card_input` iframe, placeholder "Name on Card", button "Pay €121.00", 3DS "Complete"/"Fail"); `?locale=en` turns the hosted page English under an `es-ES` browser. A 3DS "Fail" sends the buyer to `failUrl` with `status=FAILED` (Context says `cancelUrl`; both are `/api/pay/{token}` here, so nothing changes). Cleanup's payment delete path ran (4 payments) and left every run invoice at `payments_total` 0; afterwards: 0 webhooks, contact 404, no `E2E-` series, 0 drafts. ⚠️ The harness never deleted a webhook from a non-empty list: the app's disconnect removed each one first, so that cleanup path is still unproven. Holded calls, estimated from the `x-api-usage` change over two partial runs (no single full run): about 75 for a full `make e2e` (start 4, the three specs about 60, cleanup 12) and about 34 for the smoke; this task used 147 (`x-api-usage` 79 → 226).
- ➕ Quota finding (not fixed): every config page load calls `GET /api/treasuries`, one Holded call, which the Technical Details quota list leaves out. A merchant who keeps the page open and reloads it spends quota; Task 22 should name it, or the treasury list should load only when the picker opens.
- ➕ Interface (Task 18): `make e2e-run E2E_SPEC="<paths under e2e/>"` runs chosen specs on the started stack. `specs/support/config-ui.ts`: `fetchAppJson(page, path)` (in-page `fetch`; the pay pages' CSP blocks it, so it needs a page from `openAppOrigin(context, appUrl)`, which opens `/api/`, a 404 with no Holded call), `findPayUrl` polls `GET /api/invoices` (no Holded call) and reloads once, `waitForBooked(context, appUrl, invoiceId)`, `disconnectQuietly(context, appUrl)` (every spec's `afterEach`: `DELETE /api/connection`, 204 or 401). `specs/support/hosted.ts`: `pressPay(page, label)` → MONEI payment id, `readMoneiStatus(id)`. `specs/support/holded.ts`: `recordHoldedPayment`, `listWebhookUrls(appUrl)`. Specs run with `trace: "off"`: a trace holds the request bodies, and with them the keys.
- ⚠️ (Task 18) Playwright writes `error-context.md` (an aria snapshot) on every failure, also with `trace: "off"`, and it shows the value of a `type="password"` input (checked with a throwaway spec). A failure while the key form is on screen puts the keys in `test-results/` and the HTML report. `scan-logs.ts` scans both (the report ZIP too) and `e2e.yaml` uploads them only after a clean scan, so the leak fails the scan instead of leaving the runner; the cost is a failed run with no artifacts. Not fixed.
- ⚠️ (Task 18) the app log was not scanned on real traffic (`make e2e-stop` removes `e2e/.generated/app.log`; no `make` target scans it locally). Every `log()` call writes ids and `sanitizeError` output only, and run 1's log had no warning or error line; the first scan of a real run is the CI e2e job.

### Task 19: Release workflow

**Files:**
- Create: `.github/workflows/publish.yml`, `scripts/check-release-tag.mjs`, `CHANGELOG.md`

- [x] `check-release-tag.mjs`: fails unless tag `v<version>` matches `package.json` and `service/package.json`, and `CHANGELOG.md` has a section for the version
- [x] `publish.yml` on a published GitHub release: run the tag check, then call `ci.yaml` (`workflow_call`, `secrets: inherit`). Deploys stay in CodeBuild
- [x] `CHANGELOG.md` starts at 1.0.0 with "Rewrite"
- [x] run `node scripts/check-release-tag.mjs v1.0.0` (passes) and `v1.0.1` (fails)
- ➕ Interface (Task 19): `node scripts/check-release-tag.mjs <tag>` (run from the repo root) prints every problem and exits 1; a changelog section is a line exactly `## <version>` (so `## 1.0.10` does not count for 1.0.0). `publish.yml` has two jobs: `tag` (checkout, setup-node, the script) and `ci` (`needs: tag`, `uses: ./.github/workflows/ci.yaml`, `secrets: inherit`, job permissions `contents: read` + `pull-requests: read`, because a called workflow cannot ask for more than its caller grants and ci.yaml's `changes` job asks for `pull-requests: read`). In the called CI, `github.event_name` is `release`, so the `changes` and `e2e` jobs skip (Task 17): a release runs lint, typecheck and tests only. Checked: v1.0.0 passes, v1.0.1 and no tag fail, a changelog with only `## 1.0.10` fails for v1.0.0; actionlint 1.7.7 (docker) reports nothing on `publish.yml` and `ci.yaml`. Neither workflow has run on GitHub (no push, no release).

### Task 20: Docs page on docs.monei.com

**Repo:** /home/dmitriy/Work/MONEI/docs (branch `docs/holded-connector` from `master`)

**Files:**
- Create: `docs/accounting/holded.mdx`, `i18n/es/docusaurus-plugin-content-docs-docs/current/accounting/holded.mdx`
- Modify: `docs/changelog.mdx`, `i18n/es/docusaurus-plugin-content-docs-docs/current/changelog.mdx`, `sidebars.ts` (add `'accounting/holded'`)

- [x] write the page like `accounting/odoo.mdx`: what it does; before you begin (a Holded plan with API access, so not Light, Growth recommended; the merchant key levels per resource: invoices Full, contacts Read, banks Read, webhooks Full (Task 1 proved that Write alone gives no read; the rest is from the spec scopes, and e2e `connect.spec.ts` should use a key with exactly these levels to prove it); no payments level); connect (Connect with MONEI or an API key, Live or Test); send the link (Copy link into your email or message); what is recorded in Holded; test mode; limits; revoke old keys after Reconnect or disconnect
- [x] add the Spanish page and a changelog bullet in both languages
- [x] run the docs build; it must pass; curl every docs.monei.com link in the page
- ➕ (Task 20) Written in the worktree `/home/dmitriy/Work/MONEI/.worktrees/docs-holded` (branch `docs/holded-connector` from `origin/master`), not in `/home/dmitriy/Work/MONEI/docs`; committed there, not pushed. Shape follows `e-commerce/saleor.mdx` (Features, How it works diagram, Before you begin, Connect, Send the pay link, Payments in Holded, Test mode, Disconnect, Limits, Before you go live); odoo only for placement. Tags `payments`, `pay-by-link` (a new `holded` tag would be a singleton). Holded facts from public Holded pages (2026-12-11): the key is made in **Settings → API** (ES **Ajustes → API**); Starter 500 and Growth 2,000 calls a month (Holded lists no Light plan there, so the page says "a plan with a monthly API quota"). The page names `https://holded.monei.com` (not deployed yet; `serverless.yml` has no default domain) and gives no GitHub link (the repo is private; no self-hosting section until it is public). The 20-key cap is linked, not printed (the scoped-keys page states it). Limits include the Task 18 quota finding (1 Holded call per config page load). Full `pnpm qa:docs` has one failure that is also on `origin/master`, not caused by this task: `[search-tuning] docs/apis/rest/payments.tag.mdx` lacks `e232`, which the public spec (`js.monei.com/api/v1/openapi.json`) has, so the tracked API page is stale (not regenerated here). The pre-commit hook passed. The build needs `static/openapi.json` and `pnpm genapi:rest` first (generated pages reverted before the commit). The global `pnpm` shim is broken on this machine (runs the native binary through node); put the pnpm 12.9.1 binary first on PATH for the hook. Docs commit `00dc1ec7`.
- ⚠️ (Task 20) The key levels on the page (Invoices Full, Contacts Read, Banks Read, Webhooks Full, nothing on Payments) come from the spec scopes plus Task 1's "Write gives no read"; no run proved them with a key of exactly these levels (`connect.spec.ts` uses the e2e Full key). A person must create such a key and run `connect.spec.ts` and one payment with it before the page is published.

### Task 21: Verify acceptance criteria

- [x] Task 15 (Connect with MONEI) is done: v1 does not ship without it (node-sdk 3.10.0 with `holded`, `connect.test.ts` 17 cases, `connect.spec.ts` against the stub broker; ⚠️ still open outside this repo: real consent never ran (dev smoke, Post-Completion), https://github.com/MONEI/appsync-service/pull/1088 is unmerged, and the dashboards item of Task 4 is unchecked)
- [x] every route in Technical Details is covered by an integration test or an e2e spec (list below)
- [x] each draft defect in the Overview is covered by a test: comma format (Task 7, Task 9), link reaches the buyer (Task 13 GET page and Copy link in Task 18), double booking (Task 12 lost response, `markPosted`), stale open payment (Task 11 and Task 13 cancels, Task 18 partial-and-change), single tenant (Task 6 guard, Task 14 isolation) (list below; two tests added)
- [x] run the full suite: `make lint typecheck test` (0 warnings, typecheck clean, 31 files / 293 tests passed, 0 skipped)
- [x] run `make e2e` against the Holded account and the MONEI test API (2026-12-11: one run, all three specs passed: `connect` 8.1 s, `partial-and-change` 32.6 s, `pay-card` 20.1 s, including the new Copy link step; the first single green run of all three)
- ➕ Route coverage (Task 21; I = `service/test/integration/<file>`, E = `e2e/specs/<file>`):
  - `GET /` and `/assets/*`: no integration test (S3 + CloudFront in a deploy; `serveConfigUi` locally); E `connect.spec.ts` "a merchant connects, signs in again …" and every spec through `connectWithApiKeys` (loads `/` and its assets, then drives the UI)
  - `POST /api/connect/start`: I `connect.test.ts` "starts Connect, then saves only the chosen mode's key and signs the merchant in", "refuses a Holded key that fails the checks …", Reconnect "refuses a Reconnect start without a session"; I `write-guard.test.ts` "refuses POST /api/connect/start from another site"; E `connect.spec.ts` (stub broker)
  - `GET /api/connect/callback`: I `connect.test.ts` (new connection and Reconnect describes, 17 cases, including "exchanges the code only once when two callbacks arrive concurrently"); I `lambda-entry.test.ts` "returns both Set-Cookie values of the Connect callback as separate cookies"
  - `POST /api/connection`: I `connection-api.test.ts` "creates the connection, the guard and the webhook, and signs the merchant in" (and the manual connect describe); E `connect.spec.ts`, `pay-card.spec.ts`, `partial-and-change.spec.ts`
  - `POST /api/session`: I `session.test.ts` "signs in with a Holded key whose webhook list holds ours", "signs in with a MONEI key and keeps the stored key"; I `write-guard.test.ts` (4 bypass forms + "lets POST /api/session through from our own origin"); E `connect.spec.ts` (sign in with the Holded key)
  - `DELETE /api/session`: I `session.test.ts` "signs out with an expired session cookie"; E `connect.spec.ts` (sign out)
  - `GET /api/connection`: I `connection-api.test.ts` "keeps the keys, the webhook secret and every ciphertext out of the view", "warns when MONEI refuses the stored key"; I `auth.test.ts` (401 rows)
  - `PUT /api/connection`: I `connection-api.test.ts` "replaces the MONEI key with a key of the same account", "keeps the connection and its webhook when the Holded key changes, and marks the key healthy"
  - `DELETE /api/connection`: I `connection-api.test.ts` "disconnects without a MONEI call and frees the account, even when the webhook delete fails"; E `connect.spec.ts` (disconnect removes the webhook) and every spec's `afterEach`
  - `POST /api/connection/webhook`: I `connection-api.test.ts` "replaces a missing webhook for the same connection and deletes a stray one", "creates nothing when the connection's own webhook is there"
  - `GET /api/treasuries`: I `connection-api.test.ts` "lists the Holded treasury accounts"; E every spec (config page load)
  - `GET /api/invoices`: I `invoices-api.test.ts` "lists only the session connection's invoices, each with a working pay link" (and 3 more); E `findPayUrl` / `waitForBooked` in `pay-card.spec.ts`, `partial-and-change.spec.ts`
  - `POST /api/bookings/{paymentId}/retry`: I `callback.test.ts` "fails the booking at once on a Holded 403, and Retry sets it back to toBook", "refuses Retry of a booking that is not failed"; I `invoices-api.test.ts` "shows an earlier connection's failed booking under Previous connection, and its Retry books it", "refuses a Retry of another MONEI account's disconnected connection"
  - `POST /api/webhooks/holded/{connectionId}`: I `holded-webhook.test.ts` (approve, stale payment cancel, authentication describes); I `lambda-entry.test.ts` "passes a base64 webhook body to the route byte for byte, so its signature verifies"; E `pay-card.spec.ts`, `partial-and-change.spec.ts` (real Holded deliveries)
  - `GET /api/pay/{token}`: I `pay.test.ts` GET describe (4) and `return=1` describe (4); E `pay-card.spec.ts`
  - `POST /api/pay/{token}`: I `pay.test.ts` POST describe (19); E `pay-card.spec.ts`, `partial-and-change.spec.ts`
  - `POST /api/callbacks/monei/{connectionId}`: I `callback.test.ts` (29); I `lambda-entry.test.ts` "answers 500 and logs critical when the MONEI callback cannot write the booking marker"; E `partial-and-change.spec.ts` (return blocked, booked by callback alone)
  - schedule `sweep`: I `sweep.test.ts` (15); I `lambda-entry.test.ts` "books a due row when the schedule fires"
- ➕ Draft defect coverage (Task 21):
  - comma format: unit `money.test.ts` "refuses 1234,56" (and `1,234.56`, `1.005`), "writes cents as a dot decimal with two digits"; I `holdedClient.test.ts` "reads an invoice in dot format and returns amounts in cents" (pins `X-Number-Format: dot`, `X-Decimals: 2`), "records a payment with a dot amount and no treasury when none is set"; E `pay-card.spec.ts` (on the comma-format trial account the link works and the booking lands as one 121.00 collection; the spec reads Holded with dot headers, so this proves the app sends and reads dot amounts, not the comma output itself)
  - link reaches the buyer: I `pay.test.ts` "renders the pay form from our row … with no MONEI or Holded call"; I `invoices-api.test.ts` "lists only the session connection's invoices, each with a working pay link"; E `pay-card.spec.ts` step "Copy link puts the pay link on the clipboard" (➕ added in Task 21: Task 18 read only the href) and the buyer flow from that link
  - double booking: I `booking.test.ts` "finds the payment Holded stored and posts no second one", "makes no Holded call within 2 minutes of a claimed POST …"; I `repositories.test.ts` "lets only one worker claim the Holded POST until the quiet period ends"; I `callback.test.ts` "makes one Holded POST when the same callback comes twice"; I `pay.test.ts` "books a SUCCEEDED, unbooked payment once, then thanks the buyer"; E `pay-card.spec.ts` (one `121.00` entry after a callback and a `return=1`)
  - stale open payment: I `holded-webhook.test.ts` "cancels the PENDING payment when the pending amount changed, and refreshes the cached read", "answers 503 to an update for an invoice with no current payment while a pay POST holds the lock"; I `pay.test.ts` "cancels the old payment before it creates one for a changed amount"; E `partial-and-change.spec.ts` (payment A becomes CANCELED)
  - single tenant: I `repositories.test.ts` "allows one active connection per MONEI account and frees it on disconnect"; I `invoices-api.test.ts` "lists only the session connection's invoices …", "refuses a Retry of another MONEI account's disconnected connection"; I `sweep.test.ts` "books connection B's due row while connection A has 30 due rows …"; I `session.test.ts` "refuses a Holded key whose webhook has our URL for the victim's connection but another id"; I `callback.test.ts` "answers 401 with no MONEI fetch for a payment another connection made" (➕ added in Task 21: the existing 401 row used an id no connection had, so nothing pinned that the `PAY#` lookup is scoped to the URL's connection; mutation: a constant `PK` in `db/payments.ts` fails only this test) and the "another MONEI account" 204 row; unit `payLink.test.ts` "refuses a token whose payload was changed"
- ➕ E2E run (Task 21): harness Holded calls: check 1, seed 3, specs 11, cleanup 10 (25); `x-api-usage` 227 → 307 including 6 verification reads, so the run plus cleanup cost about 74 calls (the app made about 49), in line with the Task 18 estimate of 75. After `make e2e-stop`: 0 webhooks, the run's contact 404, no `E2E-` series, 0 drafts, only the spike invoice SPK-2026-002 has payments; no `monei-holded-e2e` container, volume or network, no `e2e/.generated`, clean `git status`; `e2e/playwright-report` and `e2e/test-results` (gitignored) stay on disk, as after every Playwright run. The series check read the real list (`items`, one series "Línea F"). The app log was not scanned (as Task 18: `make e2e` has no scan step; CI scans it).

### Task 22: Update documentation

- [x] `README.md` in the saleor style: overview, deploy (MONEI-hosted, or your own AWS stack), connect, take payments (Copy link), how a payment is recorded in Holded, and **Limits**: test payments are recorded as collections, and Holded may not show the connector's payment description; the first page of a link follows the browser language until the buyer presses Pay; test-mode callbacks retry only 3 times; no email sent by the connector; the MONEI payment page follows the invoice language only on the standard MONEI domain; no refunds to Holded; EUR only; one Holded account per MONEI account; no links for invoices approved before connect or while the webhook was disabled or missing; Holded quota shared with other integrations (about 5 calls per payment); once a payment succeeds (even if refunded), a remaining amount cannot be paid by link; Reconnect keeps links working, but disconnect and a new connect make links already sent invalid; revoke old MONEI keys in MONEI after Reconnect, disconnect or a refused Connect (20 active keys block every Connect plugin of the account); keys of a disconnected connection are kept up to 90 days
- [x] `CONTRIBUTING.md`: develop, test, e2e (secrets, Holded account, quota budget), smoke, release
- ➕ (Task 22) Facts from the code, `docs/holded-api-findings.md` and the progress log. README Limits add: 1 Holded call per config page load (treasury list), 100 calls a minute, one webhook per Holded event per account. Booking retry = 20 attempts, 15 min doubling to 6 h = about 3.8 days (README and docs page say "about four days"; Technical Details "About 3 days" is low). README says an unset treasury sends none (the docs page says "Holded uses its default", which no run proved). CONTRIBUTING: e2e ~74 calls per run (Task 21), smoke ~34 (Task 18 estimate), trial 5,000 calls/month; the `error-context.md` password risk and the CI-only scan; single-file runs with `DYNAMODB_ENDPOINT=http://dynamodb-test:8000`. The README docs link (`/accounting/holded/`) answers 404 until the docs page is published (Post-Completion); badges and `holded.monei.com` work only once the repo is public and deployed. ⚠️ The README key-level table and "one webhook for each event" are spec-derived and the Task 20 gate applies: a person must prove the levels with an exactly-scoped key before the repo goes public; the findings say the 409 rule is "probably" per event.

## Post-Completion

*Items that need people or outside systems. No checkboxes.*

**Connect with MONEI releases** (order matters)
- Release `common` (Task 2). Then do Task 3 (common bumps in appsync-service, authorization-service and account-service) and release those three; release `monei-node-sdk` (Task 4; Task 15 waits for it); after the appsync-service deploy, regenerate the dashboards API types, finish Task 4 there and release `dashboards`.
- Connect on the dev stage needs the dev broker deploy; Connect on prod needs all of the above in prod.

**Accounts and access**
- The MONEI-owned paid Holded plan (Growth, about €34/month, 2,000 calls/month) replaces the trial for CI e2e before the trial ends (about 2026-12-24). Repo secrets: `HOLDED_E2E_API_KEY` and `MONEI_TEST_API_KEY`; until both exist, the e2e job fails on PRs.
- The final pilot runs on the Lion King Holded account (access from Jose Luis, per the card). Delete test invoices and payments afterwards.
- Tell Alex about any Holded developer, partner or marketplace registration (card checklist).

**Deploy and smoke**
- Create the CodeBuild projects for dev and prod (`/maintenance:setup-codebuild`), the SSM parameters `/holded-monei/<stage>/*`, the encryption key, the domains `holded.monei-dev.com` and `holded.monei.com` and their ACM certificates.
- After the first dev deploy, run `make smoke-remote E2E_APP_URL=<dev origin>`. Then connect once with Connect with MONEI on dev (Test mode), pay one test invoice, and check that it is booked in Holded and that the charge has `traceDetails.source` `MONEI/Holded` (OpenSearch or admin). Revoke the Connect test key afterwards.
- Release by GitHub release (Task 19), then deploy prod through CodeBuild.

**Publishing**
- Make the repo public only after a green e2e run against Holded (card).
- Merge and publish the docs page and the changelog bullet.

**Follow-up**
- Send the invoice email with the link (`POST /invoices/{id}/send`, link in `message`), once v1 is live.
- Ask the platform team for a way to revoke a Connect key from the integration (Reconnect, disconnect and refused Connect runs each leave a key the merchant must revoke by hand; 20 active keys block every Connect plugin of the account).
