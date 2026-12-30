# Changelog

## 1.0.1

### Changed

- Connect with MONEI and Reconnect ask only for the API key of the mode that you selected, live or test.

### Fixed

- The result page says why MONEI makes no API key when the account has too many keys or is blocked.
- When MONEI does not answer in time, the page says that an unused API key can exist, and how to handle it safely.

## 1.0.0

### Rewrite

This release replaces the 0.1 draft. The draft never ran against a live Holded account. There are no payments or settings to migrate.

### Added

- Connect with MONEI or use a manual API key. Select live or test mode for each connection.
- Get a MONEI pay link for each EUR invoice that you approve in Holded while the connector is connected. Copy the link from the configuration page and send it to your customer.
- Let the customer pay the open amount of the invoice. Payments that you record in Holded by other means reduce that amount. The customer can pay with any payment method that is active in the MONEI account. The pay page shows Spanish, Catalan, English, French or Portuguese.
- Record each MONEI payment on the invoice in Holded. Failed recordings are tried again.
- Check the Holded webhook each day: enable it again, or set back a changed address or event list. Show its health on the configuration page.
- Self-host the connector on AWS. Develop and run the test suites in Docker.
