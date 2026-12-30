<p align="center">
  <a href="https://monei.com">
    <img src="https://assets.monei.com/images/logo.svg" alt="MONEI" width="200" />
  </a>
</p>

<h3 align="center">MONEI for Holded</h3>

<p align="center">
  Get a MONEI pay link for each invoice that you approve in Holded, and record each payment on the invoice in Holded.
  <br />
  <a href="https://docs.monei.com/accounting/holded/"><strong>Documentation &rarr;</strong></a>
  <br />
  <br />
  <a href="https://github.com/MONEI/MONEI-Holded/actions/workflows/ci.yaml"><img src="https://github.com/MONEI/MONEI-Holded/actions/workflows/ci.yaml/badge.svg" alt="CI" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/MONEI/MONEI-Holded/releases"><img src="https://img.shields.io/github/v/release/MONEI/MONEI-Holded?include_prereleases&label=version" alt="Version" /></a>
</p>

---

## Overview

[MONEI](https://monei.com) is a Payment Institution licensed by the Banco de Espa&ntilde;a (reg. #6911), providing API-first payment infrastructure for online and in-store commerce across Spain and Europe.

[Holded](https://www.holded.com) is an ERP and invoicing tool. This connector gives each EUR invoice that you approve in Holded a MONEI pay link. You send the link to your customer. The customer pays on the MONEI payment page with any payment method that is active in your MONEI account. The connector then records the payment on the invoice in Holded, and Holded marks the invoice paid.

The connector uses the [Holded API v2](https://api.holded.com/openapi/api2.json) and the MONEI API. It identifies itself to both with the User-Agent `MONEI/Holded/<version>`.

## Hosting

MONEI hosts the connector at `https://holded.monei.com`. To host it yourself, deploy your own AWS stack (see [Self-hosting](#self-hosting)).

## Connect

You need:

- A MONEI account. Live keys are available after MONEI approves the account. Until then, connect in test mode.
- A Holded plan with a monthly API quota. Some Holded plans have no API quota. See [Limits](#limits) for the quota that the connector uses.
- A Holded API token, made in Holded under **Settings → Developers → Credentials** (**New API Token**, **By areas**), with these levels. Set all other resources to **None**. In the Contacts area, use **Contacts**, not **Contact**. Do not use the retiring API Keys v1.

| Holded area | Resource | Level |
| --- | --- | --- |
| Sales | Invoices | Full |
| Contacts | Contacts | Read |
| Accounting | Banks | Read |
| Developers | Webhooks | Full |

In Holded, **Write** does not give read access, so Invoices and Webhooks need **Full**. The connector needs no level on Payments: it records a payment through the invoice.

1. Open the connector. Under **New connection**, enter the Holded API token in **Holded API key**.
2. Connect your MONEI account in one of these ways:
   - Select **Live** or **Test**, then select **Connect with MONEI**. Approve access in MONEI. MONEI creates an API key for the connector. Go back to the connector from the result page.
   - Select **Use a MONEI API key instead**. Enter a `pk_live_` or `pk_test_` key and select **Connect with an API key**. The key sets the mode. The connector refuses other key types.
3. The connector checks the levels of the Holded key. Then it creates a webhook in your Holded account for `invoice.create`, `invoice.approve`, `invoice.update` and `invoice.delete`. From this time, each invoice that you approve gets a pay link.

Holded refuses a second webhook for an event that another integration already receives. The connection is saved, and the page names the event. Remove the event from the other integration, then select **Recreate webhook**.

The connector encrypts the saved keys. A session lasts 12 hours. To sign in again, enter the Holded API key or a `pk_` MONEI key of the connection. A Holded key signs in only with the Webhooks level **Full**.

In **Settings**, you can:

- Select the Holded treasury account for recorded payments. You can change it later, but not clear it. The account must be in the connected Holded company: reload the page after you change the company.
- Replace the Holded key. The new key must belong to the same Holded account. If Holded cannot show the connector's webhook to the new key and the connection has no invoice yet, disconnect and connect again. If the webhook is already marked missing and there is no invoice, the key is accepted and the treasury account goes back to the Holded default.
- Replace the MONEI key. The new key must belong to the same MONEI account and mode.
- Select **Reconnect with MONEI**.

## Take payments

1. Approve an EUR invoice in Holded.
2. On the connector page, find the invoice in **Invoices**. The list shows the 50 most recently approved invoices.
3. Select **Copy link**. Paste the link into your own email or message to the customer. The connector sends no email.

The link does not expire. It shows the invoice number and a **Pay** button. Opening the link makes no Holded or MONEI call. When the customer presses **Pay**, the connector reads the open amount of the invoice in Holded and opens the MONEI payment page for that amount. Payments that you record in Holded by other means reduce the open amount. If the payment fails or the customer cancels, they come back to the link and can pay again. While a customer is in the card or Bizum check of their bank (3-D Secure), another press of **Pay** shows that a payment is in progress. MONEI ends an unanswered check after about 15 minutes (sometimes later), and the link can then open a new payment.

The connector pages are in Spanish, Catalan, English, French or Portuguese. Until the customer first presses **Pay**, the page follows the browser language. After that, the connector pages and the MONEI payment page follow the language of the invoice.

If the open amount changes while a MONEI payment waits for the customer, the connector cancels that payment, unless the customer is already confirming it. The next press of **Pay** opens a payment for the new amount.

## How a payment is recorded in Holded

MONEI sends the payment result to the connector. The connector reads the payment from MONEI and records it on the invoice in Holded:

- **Amount**: the amount of the MONEI payment.
- **Date**: the payment date in the Madrid time zone.
- **Treasury account**: the account selected in **Settings**. If none is selected, the connector sends no treasury account.
- **Description**: `MONEI <payment ID> · <payment method>`, or `MONEI TEST …` in test mode.

If the customer comes back to the link before the result arrives, the connector records the payment then.

The connector records each MONEI payment at most once. Holded accepts a payment above the open amount, so the connector checks the invoice's payments before it tries again after an unclear answer.

The **Invoices** list shows the state of each payment, for example **Recorded in Holded** or **Paid, recording in Holded**. When Holded is not available, the connector tries again: after 15 minutes, then at doubling intervals up to 6 hours, 20 times in about four days. When the Holded monthly quota is used up, the payment shows **Paid, waiting for the Holded quota reset**, and the connector records it after the reset. If Holded refuses the payment, it shows in **Needs attention**, with the invoice number and the MONEI payment ID. Record it by hand in Holded, or correct the cause and select **Retry**. Do not do both.

A payment that MONEI refunds before the connector records it is not recorded. The **Invoices** list shows it as **Refunded, not recorded**.

Once a day, the connector checks the Holded webhook. If Holded disabled it, the connector enables it again. If its address or events were changed in Holded, the connector tries to set them back, and the page says that invoices approved meanwhile may have no pay link. If that warning stays, remove the invoice events from any other Holded integration. If it is missing, the page offers **Recreate webhook**. If Holded refuses the key, the page asks for a new Holded key. Each load of the connector page also checks the MONEI key and shows a warning if MONEI refuses it.

To disconnect, select **Disconnect**. The page first lists the payments that are not recorded in Holded yet. The connector deletes its webhook in Holded. It continues to record late payments of the disconnected connection with its MONEI key: for 30 days, or while **Previous connection** still shows a payment (90 days at most). Do not revoke that key before then. When you connect the same MONEI account again, **Previous connection** shows those payments, with **Retry**.

## Limits

- **Test payments are recorded as real collections.** Holded has no test mode. In test mode, the connector records payments on the invoice in the connected Holded account, and the page shows a banner. Delete test payments in Holded afterwards. Holded does not delete an approved invoice.
- **Holded may not show the connector's payment description.** Holded can show its own text, for example `Factura <number>`, in place of `MONEI <payment ID> · <payment method>`. In test mode, rely on the banner, not on the description.
- **The first page of a link follows the browser language.** Holded webhooks give the account language, not the invoice language. The invoice language applies after the customer first presses **Pay**.
- **In test mode, MONEI sends a payment result again only 3 times.** A live payment result is sent again up to 30 times. If no result arrives, the payment is recorded when the customer opens the link and presses **Pay** again.
- **The connector sends no email.** Send the link yourself.
- **The MONEI payment page follows the invoice language only on the standard MONEI domain.** With a custom payment page domain, the MONEI page uses its usual language rules.
- **No refunds are sent to Holded.** Record a refund in Holded by hand.
- **EUR only.** An invoice in another currency gets a link, but the link tells the customer to contact you.
- **One Holded account for each MONEI account, and one connection for each Holded account.** Your test and live accounts are separate MONEI accounts. To change from test to live, disconnect the test connection first. Links of the test connection then stop working.
- **Invoices approved before you connect get no link.** Invoices approved while the webhook was disabled or missing also get no link.
- **The Holded API quota is shared.** Every key and integration of the Holded account uses the same monthly quota and the same limit of 100 calls a minute. The connector uses about 5 Holded calls for each payment, at most 1 call for each 5 minutes when a customer presses **Pay** again, about 30 calls a month for the daily webhook check, 2 calls for each sign-in with a Holded key, and 1 call for each load of the connector page, for each Holded key replacement and for each treasury account selection (the treasury account list). Approving an invoice and opening a link use no calls. On a plan with 500 calls a month, the connector can record about 80 payments a month if nothing else uses the quota.
- **One successful payment by link for each invoice.** After a MONEI payment succeeds, even if you refund it, MONEI refuses a second payment for the same invoice. If an amount is still open, the link tells the customer to contact you.
- **Links stop working after a disconnect.** Reconnect with MONEI keeps the connection, so links that you already sent continue to work. A disconnect makes them invalid, and a new connection gives new links.
- **Revoke old MONEI keys yourself.** Each Connect with MONEI and each Reconnect creates a new MONEI API key named "Holded". The connector cannot revoke MONEI keys. Revoke keys in MONEI Dashboard under **Settings → API Access**. After a Reconnect, revoke the key that it replaced. After a refused Connect, revoke the new key. After a disconnect, wait 30 days, or until **Previous connection** shows no payment (90 days at most): until then, the connector uses the key to record payments. A MONEI account can have 20 active scoped API keys. At that limit, Connect with MONEI fails for every connected plugin of the account.
- **Keys of a disconnected connection are kept for up to 90 days.** The connector deletes a disconnected connection, its keys and its data after 30 days when every payment is recorded, and after 90 days in any case.

## Self-hosting

Use Node.js 26, Corepack, and the AWS CLI. Configure AWS credentials for the deployment. Grant the deployer permission to create the CloudFormation stack `holded-monei-<stage>` and its resources. The stack uses Lambda, IAM, API Gateway, DynamoDB, S3, CloudFront, CloudWatch, EventBridge, and SNS. Grant access to upload the UI to S3 and to invalidate the CloudFront cache. The default region is `eu-west-1`.

Request a public ACM certificate in `us-east-1` for the app hostname. Make sure you can edit the DNS records for that hostname. The hostname must be public, because Holded sends webhooks only to public URLs.

In the deployment region, create `/holded-monei/<stage>/encryption-key` in SSM Parameter Store. Use a random 32-byte value in unpadded base64url. Store it as a `SecureString` with the AWS-managed SSM key. The Lambda functions read this parameter at runtime. Keep the same key across deployments: it decrypts the saved keys and signs the pay links, so a new key makes every link already sent invalid.

For CodeBuild, set `STAGE` to `dev` or `prod` and grant the build role access to these SSM `String` parameters under `/holded-monei/<stage>/`. CodeBuild requires `alarm-topic-arn`.

| Parameter suffix | Deployment variable | Value |
| --- | --- | --- |
| `domain` | `APP_DOMAIN` | App hostname covered by the ACM certificate |
| `certificate-arn` | `APP_CERTIFICATE_ARN` | ACM certificate ARN from `us-east-1` |
| `public-base-url` | `PUBLIC_BASE_URL` | HTTPS origin of the app, such as `https://pay.example.com` |
| `alarm-topic-arn` | `ALARM_TOPIC_ARN` | Existing SNS topic for CloudWatch alarms |
| `connect-url` | `MONEI_CONNECT_URL` | Connect broker origin, read only for the `dev` stage. Use `https://oauth.monei.com` |

For a manual deployment, export `APP_DOMAIN`, `APP_CERTIFICATE_ARN`, and `PUBLIC_BASE_URL`. Set `AWS_DEFAULT_REGION` to the deployment region.

Every stage except `dev` uses the MONEI Connect broker (`https://oauth.monei.com`) by default. A stage named `dev` defaults to a placeholder that fails: set `MONEI_CONNECT_URL` to `https://oauth.monei.com`. The connector calls the live MONEI API, so a key from any other broker does not work. If `PUBLIC_BASE_URL` is not set, the deploy uses a placeholder value with no error, but the app refuses to start: every route fails and the sweep does not run until you set the correct value and deploy again. No Holded webhook is changed. For a manual deployment, `ALARM_TOPIC_ARN` is optional. Set it if you have an SNS topic that permits CloudWatch to publish. Otherwise, subscribe to the topic in the stack's `CriticalAlarmTopicArn` output. The alarm fires on log lines with `level: critical`, for example a payment that Holded refuses.

```sh
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm --dir service exec osls deploy --stage prod
pnpm build:ui
```

1. Upload `service/ui/dist` to the stack's `UiBucketName`. Upload `index.html` last with `Cache-Control: no-cache`.
2. Invalidate `/` and `/index.html` on `UiDistributionId`.
3. Point the app hostname to `UiDistributionDomain`.
4. Open `<PUBLIC_BASE_URL>/` and connect.

**Connect with MONEI works only on the MONEI-hosted connector.** The MONEI Connect broker accepts the Holded callback only from `holded.monei.com`. On your own host, select **Use a MONEI API key instead** and connect with a `pk_live_` or `pk_test_` key.

## Support

- Merchant help: [documentation](https://docs.monei.com/accounting/holded/) and [support@monei.com](mailto:support@monei.com).
- Bugs in the connector: open a [GitHub issue](https://github.com/MONEI/MONEI-Holded/issues). Do not put API keys, tokens or customer data in an issue.

## Development

See the Docker commands and test setup in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
