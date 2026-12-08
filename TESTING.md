# End-to-end test plan

Goal: prove the full loop on a real Holded account with MONEI in **test mode**, before anything is published.

## What you need

| Item | Where |
| --- | --- |
| Holded API token (`sales:invoices.read`, `sales:invoices.write`, contacts read) | Holded → Settings → Developers → API tokens |
| Holded webhook secret (`whsec_…`) | Created in step 2 |
| MONEI **test** API key (`pk_test_…`) | MONEI Dashboard → Settings → API Access (test mode) |
| A public HTTPS URL for the connector | A tunnel (e.g. `cloudflared tunnel --url http://localhost:3000`) or a dev Lambda |

Use a test invoice issued to a contact you control. Do not approve real customer invoices while the
webhook is active, and remove the test payment/invoice from Holded afterwards.

## Steps

1. `cp .env.example .env`, fill it in (`LINK_SECRET` = any long random string), then
   `node --env-file=.env src/server.js`. `GET /health` must return `{"ok":true}`.
2. In Holded → Settings → Developers → Webhooks, create a webhook to `PUBLIC_URL/webhooks/holded`
   subscribed to `invoice.approve`. Put its secret in `HOLDED_WEBHOOK_SECRET` and restart.
3. Create a draft invoice for a test contact (with an email) and approve it.
   - Expected: log line `[holded] invoice.approve <number> -> https://…/pay/<id>?sig=…`.
4. Open the link.
   - Expected: redirect to the MONEI hosted payment page with the invoice's pending amount and number.
5. Pay with a MONEI test card (or test Bizum).
   - Expected: log line `[holded] payment <id> registered on invoice <id>`; in Holded the invoice
     shows the payment and status paid.
6. Open the same link again.
   - Expected: "Nada pendiente" page, no new MONEI payment.

## Things to verify and report

- [ ] Does the webhook arrive, and does the signature verify? (docs still mention "coming soon" in one place)
- [ ] Payload shape: are `id`, `documentNumber`, `isDraft` at the top level as documented?
- [ ] `GET /api/v2/invoices/{id}`: `payments_pending`, `status`, `draft`, `currency` as expected?
- [ ] `GET /api/v2/contacts/{id}`: which fields hold email and phone? (connector assumes `email`, `phone`/`mobile`)
- [ ] `POST /api/v2/invoices/{id}/payments`: accepted with `amount`/`currency`/`date`/`description`? Which treasury account does it land in without `HOLDED_TREASURY_ID`?
- [ ] Is `invoice.approve` the right trigger, or do non-draft invoices only emit `invoice.create`?
- [ ] Partial payment: pay part in Holded manually, reopen the link — is the new amount correct?
- [ ] Can an approved invoice be updated (`PUT`) to carry the pay link in `notes` without resetting fields? (Verifactu-locked invoices may reject it)
- [ ] Rate limits hit during normal use?

## Known gaps (v0.1)

See "Before production" in the README: link delivery to the payer, DynamoDB store, multi-tenant, refunds, settlement reconciliation.
