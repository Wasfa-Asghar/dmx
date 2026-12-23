# InvoiceX remote payments

Native Next.js App Router handlers for Paddle Billing and the v1.0.1 remote payment protocol. The existing login, invoice and Mollie schemas are unchanged. Only a superadmin can manage clients or request verification.

## Deployment boundaries

Use a dedicated schema-only Neon branch and a separate database role for Preview. Scope every production connection variable to Production. Never put Live secrets in Preview or local development. A change to environment variables requires a new deployment. Avoid older Preview deployment URLs that may predate isolation.

1. Check the target branch and database in Neon. Confirm a recoverable production snapshot before any migration. Run `ops/paddle/preflight.sql` read-only and check the admin tables and absence of ixp.
2. Obtain production release approval before modifying Production. Run `ops/paddle/001.sql` once on a new database. Run `ops/paddle/002-live.sql` immediately afterwards on Production only. Use the Neon SQL Editor on the selected branch or psql -X -v ON_ERROR_STOP=1 with a protected direct connection. Stop on any error. Both scripts are transactional, outside the Drizzle journal. The second requires an empty installation. Never run it on Preview.
3. Check that there are nine ixp tables in Production, a single settings row with mode live and NULL credentials, one live_gate row with sales_open false and no pilot, two order triggers, and zero orders. Check the application role has schema usage, table and sequence access. Prefer a separate owner, grant the runtime role SELECT only on live_gate. Compare public schema checks to preflight.
4. Set the variables below in Vercel. Protect secrets with Secret or Sensitive visibility. Do not use NEXT_PUBLIC_ or paste credentials into chat, Git, logs or tickets. Do not redeploy until approved.
5. Deploy the reviewed commit with the gate closed. Confirm the original dashboard, invoicing, authentication and Mollie flows. Require HTTPS, trustworthy proxy headers, synchronized clocks and no caching or body rewriting on signed routes. Redact query strings and sensitive headers in logs.

| Variable | Purpose |
| --- | --- |
| DATABASE_URL | Existing Production connection. Preview must use its own branch. |
| PADDLE_REMOTE_KEY | Generate once with openssl rand -base64 32 and store a separate protected copy. Required for store secrets and return URLs. Replacing this without re-encryption makes existing records unreadable. |
| PADDLE_LIVE_API_KEY | Live API key with transaction.read, transaction.write and checkout_settings.read. |
| PADDLE_LIVE_CLIENT_TOKEN | Live client-side token. Only this credential is sent to Paddle.js for an authorized checkout. |
| PADDLE_LIVE_WEBHOOK_SECRET | Secret for the exact Live notification destination below. |
| PADDLE_REMOTE_ENABLED | true at build and runtime after migration to enable routes, navigation and rewrites. |
| PADDLE_REMOTE_LIVE | true in Vercel Production only. The server also checks VERCEL_ENV and the database mode. |
| CRON_SECRET | Existing protected scheduler secret of at least 32 characters. Coordinate changes with all other scheduled jobs. |

## Verify before accepting payments

- Open Admin → Paddle Remote Payments → Paddle settings. Test API Connection reads https://api.paddle.com/settings/checkout-url and checks the default link. No transactions are created. Retest after changing credentials. The Production dashboard cannot write Paddle credentials.
- Confirm the Live destination subscribes to transaction.completed, transaction.payment_failed, transaction.canceled, adjustment.created and adjustment.updated. Check delivery and raw-body signature validation. Signed events are persisted before acknowledgment. Fulfillment also requires an independent transaction lookup and exact amount, currency, reference, price, product, quantity and status checks.
- In Authorized clients, register each approved store with its own ID, HTTPS origin without trailing slash, exact callback URL, approved tax category and exact genuine InvoiceX descriptions, one per line. Use a fresh random secret per store, generated for example with openssl rand -hex 32. Supply the same ID and secret to the client. Activate and test signed health. Rotate in coordination with the store. Changing client settings requires another health check.
- Signed webhooks start reconciliation after the HTTP acknowledgment. vercel.json schedules a daily recovery run in the 02:00 UTC hour for the Hobby plan. For prompt retries after downtime, schedule an additional external HTTPS GET /api/cron/paddle every minute with Authorization Bearer followed by a space and CRON_SECRET, injected securely. Allow 60 seconds and monitor delivery attempts, leases, delays and manual reviews. Verify the scheduler is actually running before any approved pilot. This repository does not provision an external scheduler.
- Obtain separate explicit approval for a single real order with store, order ID, currency and total. Only then may a database owner set pilot_client, pilot_order, pilot_amount (integer minor units), pilot_currency and a short pilot_until deadline together in ixp.live_gate. Keep sales_open false. New orders require successful API and store tests. Expiry blocks reopening the InvoiceX checkout and does not cancel a transaction already created at Paddle.
- Verify the approved checkout on mobile and desktop, close and resume, signed completion event, transaction lookup, client acknowledgment, WooCommerce fulfillment exactly once and the final redirect. Inspect totals including tax, status history, invoice number, adjustments and database integrity. Never authorize a second charge as a retry. Obtain release approval before changing sales_open to true. The original pilot evidence must remain present and verified with a delivered callback and signed completion event. The application has no button to unlock sales or mark an order paid.

## Endpoints and contracts

| Method | URL | Result |
| --- | --- | --- |
| POST | https://invoicex.store/?rest_route=/paddle-remote/v1/health | Signed JSON with origin. Returns ok and mode. |
| POST | https://invoicex.store/?rest_route=/paddle-remote/v1/order | Returns remote_order_id, transaction_id and checkout_url. |
| POST | https://invoicex.store/wp-json/paddle-remote/v1/webhook | Raw JSON with Paddle-Signature. Duplicate event IDs are idempotent. |
| GET | https://invoicex.store/paddle-remote-pay/ | Default payment link. Paddle supplies _ptxn. |
| GET | /api/paddle/return | _ptxn with poll=1 or cancel=1. Success only after verified delivery. |
| POST | /api/paddle/admin | Superadmin actions with session, origin and CSRF verification. |

Use X-PRP-Client, X-PRP-Time (Unix seconds), X-PRP-Nonce (32 alphanumeric characters) and X-PRP-Signature (hex HMAC-SHA256). Sign the operation, client ID, timestamp, nonce and raw JSON joined with newlines. Renew nonce and timestamp on retries. Order bodies contain origin, decimal string order_id, integer amount, currency, callback_url, return_url, cancel_url and items with name, description, quantity and amount. Use tax-inclusive final line totals after store discounts. Only the two-decimal currencies listed in src/lib/paddle/protocol.ts are accepted.

The callback is an HTTPS POST to the registered URL. It signs callback, client ID, timestamp and raw body joined by newlines with the same secret. JSON contains order_id, remote_order_id, transaction_id, amount, currency and status completed. The client must check totals, deduplicate fulfillment, and return HTTP 200 with {"ok":true} for both initial and repeated valid deliveries. Never fulfill from the browser event.

## Tests and rollback

Use a fresh disposable local database called ix_test for **each** run. Do not use hosted credentials. Both suites use simulated responses.

```sh
node --import tsx ops/paddle/integration.ts
node --import tsx ops/paddle/integration.ts --live-fixture
```

Keep customer sales closed if any validation is missing. To roll back, close sales and clear all pilot fields together, stop store submissions and reconcile open transactions. Preserve missed webhooks for replay. Pause the worker once pending deliveries are accounted for. Redeploy the previous application or disable the feature and rebuild. Retain ixp and the encryption key. Restore a snapshot only into a separate recovery branch first and reconcile later writes before any cutover. Never overwrite customer data to undo a code release.
