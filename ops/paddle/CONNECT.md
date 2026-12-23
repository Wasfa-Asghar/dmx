# InvoiceX store registration

The two-field process below supersedes manual onboarding in the original installation guide. Existing clients keep their IDs, signing keys, callback URLs and order history.

## Install

1. Verify the target database and Neon branch ID. Keep Production credentials and Live access out of Preview. Preview uses 001.sql. An existing Live installation already has 001.sql and 002-live.sql. Do not rerun them.
2. Back up Production and obtain approval for the new migration and code release. Run 003-connect.sql once on the selected database with a direct connection and ON_ERROR_STOP enabled. It creates ixp.connection_keys with indexes and constraints. It does not update existing rows. If the runtime uses another role, grant it SELECT, INSERT and UPDATE on the new table only. No new environment variables are needed.
3. Deploy the matching build after migration. Retain the existing encryption key. The same feature flag controls rewrites and routes. In a reverse proxy, forward the Authorization header and preserve the request body. Exclude request and response bodies, Authorization, and one-time credentials from logging and caches.
4. Keep payments closed during registration testing. A registered client must still pass signed health and the separate Live order checks. Connecting a store does not unlock the Live payment gate.

## Authorize a store

Sign in as an InvoiceX superadmin and open **Paddle Remote Payments → Authorized clients**. Enter the canonical HTTPS origin with no path, the Paddle-approved InvoiceX software category (standard or saas), and the exact approved product descriptions. Confirm that the account covers both the website and product. Generate a Secure Connection Key.

Send only the following values to the authorized store operator using a private channel.

| Plugin field | Value |
| --- | --- |
| Payment Server URL | https://invoicex.store |
| Secure Connection Key | The one-time key displayed immediately after approval |

The key expires after 15 minutes. A replacement invalidates any earlier unused key for the same origin. Revoke unused keys from Pending connections. Keep the key out of email, screenshots, support tickets and URLs. Refresh the client list after redemption. Registration records the store before the signed health check. The store appears as Connected after successful health. Disabling or re-enabling requires a fresh health check. Pre-existing clients have no recorded registration date and display that explicitly.

## Protocol

POST https://invoicex.store/?rest_route=/paddle-remote/v1/connect with application/json and an Authorization Bearer key. Only the SHA-256 digest is retained. Use numeric version 1 and string fields store_name, site_url, origin and callback_url. The origin must be canonical. Both URLs must match the approved origin. The callback is stored exactly. Extra product, price or category claims cannot override the approval.

Success returns HTTP 200 and a no-store JSON object. It contains boolean ok, numeric version, and string client_id, shared_secret, origin and callback_url. The plugin must persist the signing credentials privately before calling signed health. InvoiceX encrypts the signing secret using the existing payment key. Neither existing payment signatures nor callback bodies change.

Malformed input is rejected. A wrong, expired, replaced, revoked or consumed key cannot register a store. Concurrent redeemers share a row lock. If persistence fails the transaction rolls back. A lost response after commit requires operator review, because replay cannot return a secret. Check for an existing client before attempting recovery. Do not register the same origin again or delete its order history. Coordinate any credential rotation with the store.

## Validation and rollback

Run each suite on a separate fresh disposable local PostgreSQL database named ix_test.

- node --import tsx ops/paddle/connect-test.ts
- node --import tsx ops/paddle/integration.ts
- node --import tsx ops/paddle/integration.ts --live-fixture

The registration tests exercise the supplied JSON contract and simulated health responses. The actual WooCommerce client v1.1.0 and its SERVER-CONNECT-PROTOCOL.md were unavailable in the supplied server archive. Verify the real plugin before enabling orders. Check that the plugin stores the response, calls health successfully and receives a signed callback exactly once for an approved test order.

For rollback, revoke pending invitations and restore the prior application build. Leave the registration table and encrypted client rows intact. The previous server can still authenticate registered clients through the existing signing protocol.
