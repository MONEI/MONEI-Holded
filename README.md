# MONEI for Holded

Open-source connector between [Holded](https://www.holded.com) and [MONEI](https://monei.com).
It gives every approved Holded invoice a MONEI pay link (cards, Bizum, Apple Pay, Google Pay, and any
other method enabled in the MONEI account) and registers the collection in Holded when the customer pays.

> Status: **v0.1, basic.** Unit and end-to-end tests run against mocked APIs. It has not yet been
> run against a live Holded account — see [Before production](#before-production).

## How it works

```
Holded ── invoice.approve (webhook) ──▶ connector ── stores + logs the pay link
Customer opens  /pay/{invoiceId}?sig=…
        connector ── GET invoice (live pending amount) ──▶ Holded
        connector ── POST /v1/payments ──▶ MONEI ──▶ 302 to the MONEI hosted payment page
MONEI ── payment SUCCEEDED (callback) ──▶ connector ── POST /invoices/{id}/payments ──▶ Holded
```

- The pay link never expires: the amount is read from Holded each time it is opened, so partial
  payments and edits are respected, and a paid or cancelled invoice shows "nothing pending".
- A pending MONEI payment is reused for 6 days when the amount is unchanged.
- Both webhooks are signature-verified and idempotent; a Holded payment is registered once per MONEI payment.
- No dependencies. Node.js 20+.

## Setup

1. `cp .env.example .env` and fill it in.
2. **Holded** → Settings → Developers: create an API token (`sales:invoices.read`,
   `sales:invoices.write`, contacts read), then a webhook to `https://<PUBLIC_URL>/webhooks/holded`
   subscribed to `invoice.approve`. Copy its `whsec_…` secret into `HOLDED_WEBHOOK_SECRET`.
3. **MONEI** → Settings → API Access: copy the API key into `MONEI_API_KEY`.
4. `node --env-file=.env src/server.js`

| Endpoint | Purpose |
| --- | --- |
| `POST /webhooks/holded` | Holded events. Responds `{ ok, link }`. |
| `GET /pay/{invoiceId}?sig=…` | Signed pay link for the customer. |
| `POST /webhooks/monei` | MONEI payment callback. |
| `GET /health` | Liveness. |

## Before production

- **Deliver the link to the customer.** v0.1 stores and logs the link; it does not write it into the
  invoice. Holded's `PUT /invoices/{id}` is a full replacement (omitted fields are reset), so writing
  to `notes` safely needs testing on a real account, or a native "pay online" slot from Holded.
- Confirm on a live account: webhook payload shape, contact field names (`email`), and whether
  `invoice.approve` or `invoice.create` is the right trigger.
- Replace `src/store.js` (JSON file) with DynamoDB, and deploy behind HTTPS (e.g. Lambda + API Gateway).
- Multi-tenant: one deployment currently serves one Holded account and one MONEI account.
- Refunds (MONEI refund → Holded credit note) and settlement/fee reconciliation are not covered yet.

## Tests

```
npm test
```

## License

MIT
