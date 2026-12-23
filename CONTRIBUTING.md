# Contributing

Install Docker Engine, Docker Compose v2 or later, and Make. Run the commands from the repository root. The containers supply Node.js and pnpm. Use the `make` targets: pnpm on the host can strip the container's `node_modules` (`make install` repairs it).

## Develop and test

| Command | What it does |
| --- | --- |
| `make install` | Installs workspace dependencies. Generates the local encryption key in `.env` if it is missing. |
| `make dev` | Starts DynamoDB Local and serves the API on `http://localhost:3000`. The app builds the UI and runs the sweep every 15 minutes. Pay links and the write routes use `PUBLIC_BASE_URL` (default `http://app.holded.test:3000`, a name that resolves only inside the Docker network). For the UI, use the `make e2e-start` tunnel. |
| `make lint` | Runs the linter. |
| `make typecheck` | Checks the TypeScript types of the service, the UI and the e2e code. |
| `make test` | Starts an in-memory DynamoDB Local and runs the unit and integration tests. |

The session cookie has the `__Host-` prefix and the `Secure` flag, and the write routes accept only the `Origin` in `PUBLIC_BASE_URL`. Holded also sends webhooks only to public HTTPS URLs. To use the configuration page with real Holded and MONEI accounts, set up `e2e/.env` (see [Run the end-to-end tests](#run-the-end-to-end-tests)), run `make e2e-start`, and open the HTTPS tunnel origin that it writes to `PUBLIC_BASE_URL` in `e2e/.generated/app.env`. That stack uses the e2e Holded account: the start seeds it and deletes the connector webhooks that earlier runs left. It points Connect with MONEI at a stub broker host, so connect with the MONEI API key. Use `docker compose --profile dev down` to stop the development stack. The app creates the local table only when it is missing, so after a change to the indexes in `service/src/db/table.ts`, add `-v` to delete the local data and start again.

The unit and integration tests make no Holded or MONEI calls. Integration tests intercept Holded, MONEI and the Connect broker with `nock`. The Holded replies are sanitized real responses in `service/test/fixtures/holded/`; a file that ends in `.spec.json` comes from the Holded documentation because no real reply exists. `docs/holded-api-findings.md` records what was proven against the Holded API.

To run one test file, start the in-memory database first and point the run at it:

```sh
docker compose --profile dev up -d --wait dynamodb-test
docker compose --profile dev run --rm --no-deps -e DYNAMODB_ENDPOINT=http://dynamodb-test:8000 app pnpm exec vitest run service/test/integration/pay.test.ts
```

Without `DYNAMODB_ENDPOINT`, the run uses `dynamodb-local`, the table of `make dev`. Some tests empty their table; `lambda-entry.test.ts` refuses to load against `dynamodb-local`.

## Run the end-to-end tests

The end-to-end tests use the MONEI test API and a real Holded account. Holded has no sandbox.

1. Use a Holded account that is only for these tests. Every run deletes the connector webhooks that earlier runs left on a quick tunnel host; other webhooks stay. The account keeps the approved test invoices, because Holded does not delete approved invoices.
2. Copy `e2e/.env.example` to `e2e/.env`.
3. Set `HOLDED_E2E_API_KEY` in `e2e/.env`. Make an API token in Holded under **Settings → Developers → Credentials** (**New API Token**, **By areas**), with **Full** on invoices, invoicing settings, contacts, payments and webhooks, and **Read** on banks and usage. Do not use API Keys v1.
4. Set `MONEI_TEST_API_KEY` in the same file. Use a `pk_test_` key of a MONEI test account with card payments enabled. The account must have no active connection on the local test stack, or connect answers "already connected". Each spec disconnects at its end.
5. Run `make e2e`.
6. Run `make e2e-stop` when you finish.

`make e2e` resets the test stack and runs Playwright. The start script checks both keys, opens a cloudflared quick tunnel, starts the app behind it, and creates a numbering series `E2E-<run>` and a contact in Holded. `make e2e-stop` deletes the run's Holded payments, draft invoices, contact and numbering series, and removes the test containers, volumes and generated files. If the cleanup fails, it keeps the seed file, and the next stop tries again.

To keep the test stack running between test runs, use `make e2e-start` once. Run `make e2e-run` for each test run. To run some specs only, set `E2E_SPEC`, for example `make e2e-run E2E_SPEC=specs/pay-card.spec.ts`. Use `make e2e-stop` to clean up.

The specs reach Connect with MONEI only through a stub broker page. Real consent needs a MONEI login. Test it on a deployed dev stage.

### Holded quota

Every answered Holded call counts against the account's monthly quota, also 404, 409 and 422 answers. A 403 for a missing scope does not count. The start, seed and cleanup scripts print `Holded calls: <n>`, the calls that they made. A full `make e2e` run costs about 74 Holded calls, including the calls the app makes. A smoke run costs about 34. The Holded trial account allows 5,000 calls a month. On a paid plan, check the plan's monthly quota before you run the suite often. Use `make e2e-run E2E_SPEC=...` to run a failed spec again without a new seed and cleanup.

### Keep the keys out of logs and reports

Keep `.env` and `e2e/.env` out of commits, logs and reports. The Makefile passes `e2e/.env` to Docker Compose as an environment file.

- Keep `trace: "off"` in the specs. A trace holds the request bodies, and with them the keys.
- Set key inputs with `evaluate`, never with `fill`.
- On a failure, Playwright writes `error-context.md` in `e2e/test-results/`, also with traces off. It shows the values of password inputs. A failure while the key form is on screen puts the keys in `e2e/test-results/` and in the HTML report.

`e2e/scripts/scan-logs.ts` looks for both keys, Holded webhook secrets (`whsec_`) and the tunnel hosts in the logs, `e2e/test-results/` and the HTML report, ZIP files included. GitHub Actions runs the scan after each run and uploads the report only after a clean scan. A local `make e2e` does not run the scan. Do not share `e2e/test-results/`, `e2e/playwright-report/` or the app log from a local run. `make e2e-stop` leaves the first two on disk; delete them after a failed run.

GitHub Actions uses the repository secrets `MONEI_TEST_API_KEY` and `HOLDED_E2E_API_KEY`. The e2e workflow runs on manual dispatch and on pull requests from this repository that release: to `prod`, or from a branch with a name that starts with `release`, for example `release-1.0.1`. One run executes at a time, because runs share the Holded account and its quota. Other runs wait in the queue; none is cancelled.

## Test a deployed stage

1. Set `MONEI_TEST_API_KEY` and `HOLDED_E2E_API_KEY` in `e2e/.env`.
2. Run `make smoke-remote E2E_APP_URL=https://app.example.com`. Replace the example with the HTTPS origin of the deployed app.
3. Check the stage's Lambda logs for warnings and errors during the test.

The test connects with the two keys, approves an invoice in Holded, pays it by card on the MONEI page, checks that Holded records the payment, and disconnects. It uses its own seed and deletes the Holded data after the run. It also scans its output for the keys. It leaves the containers and the seed of a local stack alone, so you can also run it against the tunnel origin of `make e2e-start`. Like every run, it deletes the connector webhooks on quick tunnel hosts, and Holded allows one webhook per event. Disconnect a connection on the local stack before the test: the test connects with the same MONEI test key, which answers "already connected" while that connection is active.

## Release

1. On a `release-<version>` branch, increase the versions in `package.json` and `service/package.json`.
2. Add a `## <version>` section to `CHANGELOG.md`. Merge the pull request when the end-to-end suite is green.
3. Publish a GitHub release with the tag `v<version>`.

The publish workflow runs `node scripts/check-release-tag.mjs <tag>`, which fails unless the tag matches both versions and the changelog has the section. Then it runs lint, type checks and tests. Nothing is published to npm. CodeBuild deploys the dev and prod stages (see [Self-hosting](README.md#self-hosting)).
