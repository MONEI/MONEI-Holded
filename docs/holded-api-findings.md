# Holded API v2 findings (spike, 2026-12-10)

Holded trial account, number format comma, API v2 at `https://api.holded.com`. Two keys: "full" (Write on invoices, invoicing settings, contacts, payments, webhooks; Read on banks and usage) and "narrow" (the same, with Read on invoices). The spike used 53 Holded calls; Holded counted 48 (403s do not count). Since 2026-12-10 18:59 UTC the "full" key (`HOLDED_E2E_API_KEY`) has Full on invoices, invoicing settings, contacts, payments and webhooks, and Read on banks and usage; Task 9 captured the webhook and contact replies with it (14 calls, below). Fixtures: `service/test/fixtures/holded/` (API responses as `{status, body}`; webhook deliveries as `{headers, body}`, with `body` the raw bytes as a string).

## Keys and scopes

| Question | Answer |
| --- | --- |
| Does a Write level also allow reads? | **No.** The full key gets 403 on `GET /invoices`, `GET /contacts/{id}`, `GET /payments` and `GET /webhooks`. A key that reads and writes a resource needs Full. |
| What does a missing scope return? | 403, `application/problem+json`, `detail: "Insufficient permissions: <scope> required."` (for example `sales:invoices.read`, `sales:invoices.write`, `contacts:contacts.read`, `accounting:payments.read`, `developers:webhooks.read`). The body names the scope. Fixtures `error-missing-read-scope.json`, `error-missing-write-scope.json`. |
| Write probe `POST /invoices/000000000000000000000000/payments` | Without `sales:invoices.write`: 403 (the scope is checked first). With it: 404 `"Document with ID 000000000000000000000000 not found"` (`invoice-payment-probe-not-found.json`). The probe works: 404 = allowed, 403 = scope missing. |
| `GET /invoices/000000000000000000000000` with the read scope | 404, `detail: "Not Found"` (`invoice-not-found.json`). |
| Levels the connector needs (from the spec scopes; only "Write gives no read" was run) | Invoices Full (read the invoice, record the payment), Contacts Read, Banks Read (treasury picker), Webhooks Full (list, get, create, enable, delete). No payments level: the payment POST uses `sales:invoices.write`, and bookings are found through the invoice (below). The e2e key also needs Write on invoicing settings and Full on contacts and payments (seed and cleanup). |
| Scopes per endpoint | In the OpenAPI spec, `security[].bearerAuth`. `GET /webhooks`, `GET /webhooks/{id}` and `GET /webhooks/events` need `developers:webhooks.read`; create, enable and delete need `developers:webhooks.write`. `POST /invoices/{id}/payments` needs `sales:invoices.write` (not a payments scope). `GET /payments` needs `accounting:payments.read`. |

## Quota and rate limit

| Question | Answer |
| --- | --- |
| `GET /api/v2/usage` | `{type: "automation_token", period: "2026-12", usage, limit: 5000, count, secondary_usages: {<operation>: n}, user_usages, next_plan, next_limit}` (`usage.json`). The trial limit is 5000. |
| Which calls count? | Every answered call counts, also `GET /usage`, 404, 409 and 422. A 403 for a missing scope does not count (no usage header; 45 calls, 5 of them 403, usage 40). |
| Headers on success | `x-api-usage` and `x-api-usage-remaining`. No `X-RateLimit-*` header on a 200. A 429 was not provoked (it would cost quota and time). |
| Latency | Most calls take 0.2-1 s. In one window of about 2 minutes (17:25-17:27 UTC) calls were slow: numbering series create 6.8 s, contact create 4.0 s, invoice create 9.0 s, invoice read 15.5 s, the next read 6.0 s, approve 8.7 s; one later payment POST took 5.7 s. The cause is unknown. An 8 s deadline would have cut 3 of 53 calls. |

## Amounts and language

| Question | Answer |
| --- | --- |
| Comma account, no headers | `"1234,56"`, `"0,00"`; no thousands separator (`invoice-draft-comma.json`). |
| `X-Number-Format: dot` + `X-Decimals: 2` | `"1234.56"`, `"0.00"`, `"-500.00"` (`invoice-draft-dot.json`, `invoice-overpaid.json`). |
| Webhook amounts | Dot strings whatever the account format: `"1234.56"` in invoice events, but `"1500"` (no decimals) in a payment event; line `price` is a float (`1234.5599999999999`). |
| `language` from the API | The code sent at creation (`"en"`, `"fr"`), returned by `GET /invoices/{id}`. |
| `language` in webhooks | **Not reliable.** `invoice.create` and `invoice.update` say `"es"` (the account default) for invoices whose API value is `en` and `fr`; `invoice.approve` sends `null`. |

## Webhooks

| Question | Answer |
| --- | --- |
| `GET /webhooks/events` | Not run (the spike keys had no `developers:webhooks.read`; Task 9 did not need it). `invoice.{create,update,delete,approve}` and `payment.{create,update,delete}` were accepted at create. |
| Create | 201 `{id, url, events, version: "v1", enabled: true, created_at, updated_at, secret, disable: null}`. The secret is `whsec_` + 64 characters (`webhook-create.json`, secret replaced). |
| A second webhook for an event that is taken | 409, plain JSON `{"message": "Account \"<holdedAccountId>\" already has a webhook subscribed to event \"invoice.create\""}` (`webhook-conflict.json`). The message names one event, so the rule is probably one webhook per **event** per Holded account; a second webhook for other events only was not tried. The narrow key got this 409 for the full key's webhook. |
| Do keys share webhooks? | Yes for writes: a webhook created with the full key was deleted with the narrow key (proven: the full key could then create a webhook for the same event, 201). List and `GET /webhooks/{id}` visibility per key: not run (no second key with a read scope). |
| Delete | 204, also for an id that is already deleted (delete is idempotent; a 204 proves nothing). |
| Webhook write probe `POST /webhooks/000000000000000000000000/enable` | Run 2026-12-11 on dev with a key that had Webhooks **Read** (Invoices Full, Contacts Read, Banks Read): connect answered 400 and sign-in 401, both "The Holded API key needs the developers:webhooks.write permission." Holded checks the scope before the id, as for the invoice payment probe. The same levels with Webhooks **Full** connected (201), signed in and created the webhook. Fixture `error-missing-webhooks-write-scope.spec.json` is the spec shape of that 403, not a captured reply. |
| `PUT /webhooks/{id}` (update url and events) | Run 2026-12-11 (Full key, e2e stack). Body `{url, events}` (no `description`) answers 204 with no body and no content type. The events are replaced by the list sent: a PUT with 3 events left 3. The **secret does not change** and `enabled` stays `true`; `disable` stays `null`. `updated_at` takes the time of the PUT. The daily check's repair (`checkWebhookHealth`) was proven end to end: it read the webhook with `invoice.approve` removed, sent one PUT with the 4 events (204), set health `changed`, a later GET showed the 4 events with the same secret, and an invoice approved next was delivered with a valid signature (the app wrote its invoice row). An unchanged webhook costs one GET and no PUT. |
| Revoking the key that created a webhook | Not run: key revocation needs the UI, and it would break the e2e key. |
| Headers | `x-holded-webhook-{event,date,signature,id,account-id,version}`, `content-type: application/json`, `user-agent: Go-http-client/2.0`. `x-holded-webhook-id` is the **subscription id** (the same value on every delivery), not a delivery id. `x-holded-webhook-date` is `2026-12-10T17:25:34Z` (seconds, UTC). |
| Signature | `x-holded-webhook-signature: sha256=<hex>` = HMAC-SHA256 of the **raw body**, with the whole secret string (`whsec_…`, prefix included) as the key. Lowercase hex. `<date>.<body>` does not match. All 21 deliveries verified (`webhooks/signature.json`). |
| Redelivery | Seen once: a delivery answered 500 came again 66 s later with the same body bytes, date and signature. There is no delivery id, so a handler must be idempotent. The retry count, the behaviour on 503 and when Holded disables a failing webhook were not seen. |
| Body shape | camelCase. `invoice.create` (draft): full invoice, `isDraft: true`, `documentNumber: null`. `invoice.approve`: sparse: `id`, `type`, `documentNumber`, `date`, `contactId`, `total`, `subtotal`, `isDraft: false`, every other field `null`. `invoice.update`: full invoice, `isDraft: null`, with `approvedAt`, `paymentsPending` and `payments[] {paymentId, amount, date, paymentMethod}`. `invoice.delete`: `{id, type, documentNumber, contactId}`. |
| Events on approve | `invoice.approve` and `invoice.update` in the same second; the order changes (approve first for invoice A, update first for invoice B). |
| Events on a recorded payment (API) | `payment.create` and `invoice.update`. Deleting a payment: `payment.delete` and `invoice.update`. |
| Editing a payment amount (`PUT /payments/{id}` `{amount: "20.00"}` on a 10.00 payment) | 200 `{"status": 1}`; only `payment.update` fires (amount `"20"`, `status: "partial_paid"`). The invoice does not change: `payments_total` stays `"10.00"`, `payments_pending` stays `"111.00"`, and no `invoice.update` fires. So every change of the invoice's pending amount seen in the spike fires `invoice.update`. Edits in the Holded UI were not tried. |
| `payment.create` body | `{id, description, amount, contactId, contactName, date, status: "paid", bankingAccountId, reconciliationStatus}`. **`description` is `"Factura SPK-2026-001 "`, not the description we sent** (`"MONEI TEST spikepay0001 · card"`). |
| Events on cancel | Not seen: `POST /invoices/{id}/cancel` answered 422 `"Invoice could not be cancelled"` for an approved, partly paid invoice and for an approved, unpaid one (`invoice-cancel-refused.json`). The spec has no `invoice.cancel` event. |
| Approved at creation (`invoice.create` with `isDraft: false`) | Not run: the API has no flag for it; it depends on an account setting ("auto-approve new documents"). |

## Recording payments

| Question | Answer |
| --- | --- |
| Response | 201 with `{"status": "<invoice status before this payment>"}` (`"pending"`, then `"partial"`), not an empty body (`invoice-payment-created.json`). |
| Without `treasury_id` | Accepted. The trial has no treasury account (`treasury-accounts-empty.json`); `payments_detail[].bank_id` is `""`. |
| Partial amount (234.56 of 1234.56) | `status: "partial"`, `payments_pending: "1000.00"` (`invoice-partial.json`). |
| Amount above the pending balance (1500.00 of 1000.00) | **Accepted** (201). `status: "completed"`, `payments_total: "1734.56"`, `payments_pending: "-500.00"` (`invoice-overpaid.json`). Holded never refuses a second booking. |
| When does it show? | In `GET /invoices/{id}` `payments_detail[] {id, amount, date, bank_id}` 0.6 s after the POST (the first read). `payments_detail` has no description. `GET /payments?document_id=` was not run (no `accounting:payments.read`). Its spec item has no `description` field (`id, bank_account_id, contact_id, contact_name, amount, date, status, reconciliation_status, total_*, document_type, document_id`), and the payment webhooks show `"Factura <number> "`. **A booking cannot be found by its description.** |
| Date | `date: "2026-12-10"` is returned as `"2026-12-10"` by the API and as `"2026-12-09T23:00:00+00:00"` (Madrid midnight) in webhooks. |

## Cleanup

| Item | Result |
| --- | --- |
| Approved invoice | `DELETE` → 422 `"Cannot delete document <id> because it has already been approved or reported"` (`invoice-delete-approved-refused.json`), also in a series with `verifactu_excluded: true`. Cancel → 422 (above). Approved invoices stay. |
| Draft invoice | `DELETE` → 204; fires `invoice.delete`. |
| Payment | `DELETE /payments/{id}` (`accounting:payments.write`) → 204; fires `payment.delete` and `invoice.update`. |
| Contact with approved invoices | `DELETE` → 204. |
| Numbering series with approved invoices | `DELETE /numbering-series/invoice/{id}` → 204. |
| Finding a run's invoices (Task 17, 2026-12-11) | `GET /invoices?contact_id=<id>&approval_status=draft` returned the run's draft; `approval_status=draft` alone returned 0 items while 2 approved invoices exist; `contact_id` of a deleted contact returned 0 items. Both filters are applied, so e2e cleanup lists by contact and approval status. |

## Left in the trial account

Two approved invoices, `SPK-2026-001` (1234.56) and `SPK-2026-002` (121.00), with no payments, whose contact and series are deleted. No webhook should be left: the deletes of W1 (both keys), W3 and W4 (narrow key) and W6 were proven by a later create for the same events (201); the last deletes, of W5 and W7, answered 204, and Task 9 found an empty webhook list, so none is left.

## Task 9 captures (2026-12-10, Full key, 14 calls)

| Question | Answer |
| --- | --- |
| `GET /webhooks` with no webhook | `{"items": [], "cursor": null, "has_more": false}`. This proves the W5 and W7 deletes of the spike. |
| Create to a `.test` host | 422 `{"message": "The URL is not allowed. Only publicly accessible URLs are accepted."}`. `https://example.com/...` was accepted (201). |
| `GET /webhooks?limit=1` with one webhook | Items as in the spec: `{id, url, events, version, description, enabled, created_at, updated_at}`, with no `secret` and no `disable` (`webhooks-list.json`). A page with `has_more: true` was not seen. |
| `GET /webhooks/{id}` | The create body again, **with the secret** and `disable: null` (`webhook-get.json`, secret replaced). A disabled webhook was not seen; its `disable {at, reason, by}` shape comes from the spec. `updated_at` is `null` until the first `PUT` (seen 2026-12-11). |
| `GET /webhooks/{id}` after a delete | 404 `application/problem+json`, `detail: "Webhook with ID <id> not found"` (`webhook-not-found.json`). |
| `GET /contacts/{id}` | `name`, `email` (and every spec field; `defaults.language`) (`contact.json`). The contact was deleted (204). |
| A wrong Bearer key | 401 `application/problem+json`, `detail: "Invalid API token format."`, both for a random string and for a fake key in the real key's shape (`error-invalid-key.json`). A revoked real key was not tried (revocation is UI only). Holded made 14 calls in Task 9 in all. |
| 429 headers | Not provoked. The Holded rate-limit page (https://www.holded.com/developers/rate-limiting) gives `Retry-After` (seconds), `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (Unix timestamp, seconds) and `X-RateLimit-Window` (`minute` or `month`), and the body `type: https://api.holded.com/problems/rate-limit` (`rate-limit-minute.spec.json` is that example; `rate-limit-month.spec.json` is built from it). |

## Fixtures not captured

No real reply exists for these, so tests use a fixture whose name ends in `.spec.json` (or build the case from the spec):

- a non-empty `GET /treasury/accounts` (Task 10): the trial has no treasury account; `treasury-accounts.spec.json` is the spec example
- a 429 (Task 9): `rate-limit-*.spec.json`, from the Holded rate-limit page
- a disabled webhook (Task 14): `disable` from the spec
- `draft: null` on `GET /invoices/{id}`: the spec types it `boolean | null`; every real reply had `true` or `false`. A null is read as draft only when `document_number` is null (approved invoices have a number).
