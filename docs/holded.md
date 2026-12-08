---
id: holded
title: Holded
sidebar_label: Holded
description: Add a MONEI pay link to your Holded invoices and register collections automatically.
---

**MONEI for Holded** is an open-source connector that lets your customers pay Holded invoices
online with MONEI — cards, Bizum, Apple Pay, Google Pay and every other payment method enabled in
your account — and marks the invoice as paid in Holded when the payment succeeds.

## Features

- A pay link for every approved invoice
- The amount is always the invoice's pending balance in Holded
- Successful payments are registered on the invoice automatically, in the treasury account you choose
- Signed webhooks on both sides

## Before you begin

- A MONEI account with at least one [payment method configured](/payment-methods/)
- A Holded plan with API access, and a user who can open **Settings → Developers**

## Installation

1. Deploy the connector from [github.com/MONEI/MONEI-Holded](https://github.com/MONEI/MONEI-Holded) and note its public URL.
2. In Holded, create an **API token** and a **webhook** to `https://YOUR_URL/webhooks/holded` for the `invoice.approve` event.
3. In your MONEI Dashboard, go to **Settings → API Access** and copy your API key.
4. Set the environment variables listed in the repository README and start the connector.

## Usage

Approve an invoice in Holded. The connector generates its pay link; send it to your customer.
When they pay, the payment appears on the invoice in Holded.

## Troubleshooting

- **The invoice is not marked as paid** — check that the API token has the `sales:invoices.write` scope.
- **"Nothing pending"** — the invoice is a draft, cancelled, or already fully paid in Holded.
