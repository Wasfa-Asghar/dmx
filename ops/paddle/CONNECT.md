# InvoiceX Paddle · Shared secret API · Client 1.1.0

This replaces registration and per-site connection keys for new stores. The WordPress plugin runs on a WooCommerce store only. InvoiceX hosts the existing checkout, webhook and worker.

## Setup

**Store owner** — Install the InvoiceX Paddle ZIP in WordPress, activate it, then open WooCommerce → Settings → Payments → InvoiceX Paddle. The server URL is fixed to https://invoicex.store. Enter the shared secret and save. The plugin submits the website automatically. Keep the gateway option selected for automatic availability. The server independently requires approval and live payment authorization. A blank password keeps the encrypted value. Re-enter it if WordPress authentication salts change.

The supplied client requires PHP 8.1+, OpenSSL, WooCommerce, HTTPS at the site root and MySQL or MariaDB advisory locks. It accepts one line of a genuine simple virtual product whose name and SKU are both exactly InvoiceX. Quantity can exceed one. It rejects mixed products, fees and shipping. Do not rename unrelated products. A different legitimate catalog mapping requires adapting the client's eligibility check.

**InvoiceX operator** — Open [Authorized clients](https://invoicex.store/admin/paddle?tab=clients) and refresh the list. Confirm the exact HTTPS domain belongs to the intended operator and that the sale of InvoiceX through this store is authorized. Click **Approve website**. InvoiceX contacts the store to verify the plugin. Only successful verification activates the store. This approval does not grant Paddle authorization or unlock sales. The plugin checks approval on demand and caches results for up to one minute. The server refuses orders from a disabled store immediately. An existing authorized client retains its ID and order history.

Set these server-only variables in the intended Vercel environment. Use different test values and a separate database for Preview. Redeploy after changes. Leave all existing Paddle credentials, encryption keys, webhook, default payment link, jobs and payment gates unchanged. No migration is required for this update.

| Variable | Value |
| --- | --- |
| PADDLE_REMOTE_SHARED_SECRET | 32 random bytes as 64 lowercase hexadecimal characters. Generate privately with `openssl rand -hex 32`. Use the literal text as the HMAC key. |
| PADDLE_REMOTE_DESCRIPTION | Accurate, Paddle-approved InvoiceX description shared by the authorized websites |
| PADDLE_REMOTE_TAX_CATEGORY | Approved software category, either `standard` or `saas`. Confirm the correct one with the account owner. |

Only share the common secret privately with mutually trusted operators. The common signature alone cannot establish the store identity. New stores must also supply their verified installation proof. An unauthorized website cannot be a callback or return target. The client must independently verify each payment with InvoiceX over HTTPS. If one store loses the secret, rotate it on the server and every store. Use Disable client to revoke a website. Reconcile pending orders before offboarding. Enabling it again verifies the current installation. Keep PADDLE_REMOTE_ORIGINS only for existing shared-v1 stores that already used that setting. New approval requests need no environment changes. Existing clients using earlier individual credentials continue on their existing protocol. A store already using an older ID cannot create a second shared identity.

## Signed requests from WooCommerce

Use HTTPS POST, UTF-8 JSON, no redirects. Do not put keys in URLs. The path suffix is also the operation name used in the signature.

| Operation | Exact endpoint |
| --- | --- |
| health | `https://invoicex.store/?rest_route=/paddle-remote/v1/health` |
| order | `https://invoicex.store/?rest_route=/paddle-remote/v1/order` |
| confirm | `https://invoicex.store/?rest_route=/paddle-remote/v1/confirm` |

The plugin derives a stable identifier automatically. The signed health call submits a new website. The plugin includes origin and installation in every signed request body. It generates a 32-byte random seed once, stores it privately as lowercase hex and uses the hex text as the HMAC key. The installation field is the lowercase hex HMAC-SHA256 of `invoicex-store-v1|` followed by the canonical origin. Keep both the seed and installation private. Exclude request bodies from logging. All hexadecimal values are lowercase. Use the exact JSON bytes sent on the wire. Each separator below is one LF byte. There is no trailing LF after the raw body.

```php
$id = 'ixs_' . substr(hash('sha256', $origin), 0, 40);
$time = (string) time();
$nonce = bin2hex(random_bytes(16));
$body = wp_json_encode($data, JSON_UNESCAPED_SLASHES);
$signature = hash_hmac('sha256', implode("\n", [$operation, $id, $time, $nonce, $body]), $secret);
```

| HTTP header | Value |
| --- | --- |
| Content-Type | application/json |
| X-PRP-Client | Derived ID |
| X-PRP-Time | UTC Unix seconds, maximum skew 300 seconds |
| X-PRP-Nonce | New 32-character random hexadecimal value on every attempt |
| X-PRP-Signature | 64-character HMAC-SHA256 hex digest |

### Health

Send the origin and installation only. A new store receives HTTP 200 with `{"ok":true,"mode":"live","approval":"pending","payments_available":false}`. Pending stores cannot order or confirm. Duplicate submissions reuse the existing record. Disabled stores cannot reinstate themselves. After approval, health returns approval set to approved and a boolean payments_available. It may remain false while sales are locked. The order handler always checks the exact payment gate.

### Approval verification

The authenticated superadmin action sends HTTPS POST to the canonical origin at `/?rest_route=/invoicex/v1/verify`. It uses a validated public IPv4 address with TLS host verification and no redirects. The body contains origin and a 32-byte random challenge nonce encoded as hex. X-PRP-Time contains Unix seconds. The signature header X-PRP-Signature contains hex HMAC-SHA256 over verify, time and the raw body joined with LF bytes. Reject invalid signatures, mismatched origins or timestamps outside 300 seconds.

Return HTTP 200 with JSON fields pin and signature. The pin is the SHA-256 hex digest of the installation string. The response signature is hex HMAC-SHA256 over verified, origin, nonce and pin joined with LF. Both signatures use the common secret. The server stores only the verified digest. An invalid or unreachable verification response leaves the website inactive. Avoid a redirect at the verification URL.

### Order

```json
{
  "origin": "https://shop.example.com",
  "installation": "REPLACE_WITH_PRIVATE_64_HEX_INSTALLATION_VALUE",
  "order_id": "4321",
  "amount": 1299,
  "currency": "USD",
  "product": "InvoiceX",
  "quantity": 1,
  "callback_url": "https://shop.example.com/?rest_route=/invoicex/v1/paid",
  "return_url": "https://shop.example.com/checkout/order-received/4321/?key=EXAMPLE",
  "cancel_url": "https://shop.example.com/checkout/order-pay/4321/?pay_for_order=true&key=EXAMPLE"
}
```

Use the permanent WooCommerce numeric order ID as a positive decimal string of up to 20 digits. Amount is the final integer minor-unit total including tax and discounts, 1 through 100000000, at least one minor unit per unit. Quantity is an integer from 1 to 10000. Send no items array. All supported currencies use two decimal places. The server accepts USD, GBP, EUR, CAD, AUD, NZD, CHF, SEK, NOK, DKK, PLN, SGD and HKD, subject to Paddle and account limits. All URLs must use the signed HTTPS origin. The callback must match the exact path and query shown above.

Example HTTP 200 response with illustrative transaction ID

```json
{"remote_order_id":1001,"transaction_id":"txn_0123456789abcdefghijklmnop","checkout_url":"https://invoicex.store/paddle-remote-pay/?_ptxn=txn_0123456789abcdefghijklmnop"}
```

Persist both IDs against the local order before redirecting to the returned checkout URL. Validate the InvoiceX HTTPS host, checkout path and matching transaction ID. An identical order retry uses fresh authentication and reuses the pending transaction. Keep the same order ID, amount, quantity, currency and URLs. Never invent another order ID after a timeout. Changes or uncertain transaction creation require review. Closing checkout returns to cancel_url. A browser event cannot authorize fulfillment.

## Signed callback and independent verification

After a signed Paddle completion event and a matching direct Paddle lookup, InvoiceX sends HTTPS POST to the exact callback_url with Content-Type application/json, X-PRP-Client, X-PRP-Time and X-PRP-Signature. There is no callback nonce. Example body

```json
{"order_id":"4321","remote_order_id":1001,"transaction_id":"txn_0123456789abcdefghijklmnop","amount":1299,"currency":"USD","status":"completed"}
```

```php
$expected = hash_hmac('sha256', implode("\n", ['callback', $id, $time, $rawBody]), $secret);
$valid = hash_equals($expected, $receivedSignature);
```

1. Validate the expected store ID and timestamp within 300 seconds, then check the signature over the untouched bytes. Lock the local order and match the gateway, original ID, both saved references, amount, currency and completed status.
2. Send the six callback fields plus the store's own origin and installation to **confirm** with a new signed request. Use the fixed InvoiceX URL, TLS verification and no redirects. Only HTTP 200 with `{"ok":true,"verified":true}` authorizes first fulfillment. Any other result leaves the order unpaid.
3. Call WooCommerce payment_complete once with the matching transaction ID. Return HTTP 200 with `{"ok":true}` only after durable success. For the same already-paid transaction return the same acknowledgment without fulfilling again. Reject conflicts.
4. Timeouts, redirects, non-200 replies and invalid acknowledgments are retried with backoff. InvoiceX releases the customer to return_url only after confirmed delivery. Keep callback processing under the nine-second delivery deadline.

### Errors and rollout

Errors use `{"code":"replay","message":"Duplicate request.","data":{"status":409}}`. HTTP 400 indicates bad input, 403 invalid authentication, scope or URLs, 404 unavailable route or reference, 409 replay, conflicting state or unverified receipt, 429 rate limiting and 502/503 upstream problems, configuration or a payment lock. Re-sign retries, back off, and reconcile ambiguous outcomes. Never log request bodies, order keys, signatures or credentials.

Run `node --import tsx ops/paddle/integration.ts --shared` on a fresh disposable local PostgreSQL database named ix_test. Repeat the suite without arguments and with --live-fixture on separate fresh databases. These use simulated Paddle responses. Test on the actual approved store before separately authorizing customer payments. The prior release does not understand newly approved stores. Before rollback, pause the gateway and reconcile shared orders. Preserve the database and deploy the matching approval code again before resuming.

