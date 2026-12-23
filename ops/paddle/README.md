# InvoiceX remote payments

Disabled by default. Use a separate Sandbox database and a test WooCommerce store before enabling Live. Keep API keys, shared secrets, connection strings and webhook secrets out of Git, tickets and logs.

## Install on an isolated environment

1. Back up the database. Inspect it with `psql -X -v ON_ERROR_STOP=1 -f ops/paddle/preflight.sql` using your protected PostgreSQL connection. Confirm the expected admin tables and that schema ixp is absent.
2. Run `psql -X -v ON_ERROR_STOP=1 -f ops/paddle/001.sql` once. This transactional migration is separate from the Drizzle journal. Grant the app role access to the ixp schema, its tables and sequences if using a separate migration role.
3. Use the host's secret manager to set the following server variables. Never prefix them with NEXT_PUBLIC_.

| Variable | Value |
| --- | --- |
| DATABASE_URL | Existing application database for the chosen environment. |
| PADDLE_REMOTE_KEY | Generate once with `openssl rand -base64 32`. Back up separately. Replacing this key without re-encryption makes stored credentials and URLs unreadable. |
| CRON_SECRET | At least 32 random characters. Retain a suitable existing scheduler secret or generate separately with `openssl rand -hex 32`. Coordinate any change with other jobs. |
| PADDLE_REMOTE_ENABLED | Set true at build and runtime only after migration. Rebuild after changing this flag. |
| PADDLE_REMOTE_LIVE | Keep false until full acceptance. Enabling this flag only unlocks the Live selector. |

4. Run the existing typecheck, tests and production build. Require HTTPS, trustworthy proxy headers and synchronized clocks. Disable caching and body transformations for checkout, signed requests and webhooks. Strip sensitive headers and query strings from logs.
5. Schedule an HTTPS GET every minute to `/api/cron/paddle` with `Authorization: Bearer <CRON_SECRET>` using secure scheduler injection. Allow 60 seconds. Check jobs and failed callback attempts regularly.

## Configure Sandbox

Sign in to InvoiceX as a superadmin. Open **Admin → Paddle Remote Payments → Paddle settings**.

- In Paddle Sandbox under **My account → Settings → Authentication**, choose an API key with only `transaction.read`, `transaction.write` and `checkout_settings.read`. Use a separate client-side token beginning with `test_`.
- In **Events → Notifications**, open the URL destination and copy its Secret key. Select transaction.completed, transaction.payment_failed, transaction.canceled, adjustment.created and adjustment.updated.
- Match the payment link and webhook below. Save all three credentials and click **Test API Connection**. The test checks the API key and default link, not a charge or webhook delivery.

| Purpose | URL |
| --- | --- |
| Default payment link | https://invoicex.store/paddle-remote-pay/ |
| Webhook | https://invoicex.store/wp-json/paddle-remote/v1/webhook |
| Client health POST | https://invoicex.store/?rest_route=/paddle-remote/v1/health |
| Client order POST | https://invoicex.store/?rest_route=/paddle-remote/v1/order |

The canonical origin is pinned in `src/lib/paddle/core.ts`. For staging, use a matching HTTPS test origin there, in the Sandbox configuration and in the browser test. A preview URL alone will not change this origin.

In **Authorized clients**, register each approved store with its own ID, HTTPS origin without trailing slash, exact callback URL, approved tax category and exact InvoiceX descriptions, one per line. Use a new random secret per store, for example `openssl rand -hex 32`. Configure the same ID and secret in the WooCommerce client, activate and test health. Coordinate secret rotation with the store. The sender uses the original protocol and the receiver must acknowledge repeat deliveries without fulfilling twice.

## Test and roll back

Run `node --import tsx ops/paddle/integration.ts` only with DATABASE_URL pointing to a clean disposable local database named ix_test. This suite uses simulated Paddle and client responses. Run the opt-in browser test with a pending Sandbox transaction URL in IX_SANDBOX_CHECKOUT_URL using `npx playwright test e2e/paddle-remote.spec.ts`. Keep traces and reports private.

Verify successful and failed payments, close and resume, duplicate requests, tax-inclusive totals, store acknowledgment, signed webhooks, adjustment holds and real WooCommerce idempotency. Confirm the original dashboard, invoice flows and Mollie still work. Do not enable Live until these tests pass.

For rollback, stop new orders at each store, drain or reconcile pending transactions, preserve missed webhooks for replay and pause the worker. Redeploy the previous release or disable the feature and rebuild. Retain ixp and its encryption key. Never delete or re-create an uncertain payment to force a retry.
