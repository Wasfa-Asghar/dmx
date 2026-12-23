import {
  check,
  validUrl,
  hash,
  sign,
  equal,
  now,
  decode,
  unseal,
  sql,
  limited,
  type Client,
  type Line,
  type Urls,
  type Order,
} from "./core";
export const currencies =
  "USD GBP EUR CAD AUD NZD CHF SEK NOK DKK PLN SGD HKD".split(" ");
export async function authenticate(r: Request, route: string, b: Buffer) {
  const h = (k: string) => r.headers.get("x-prp-" + k) || "";
  const id = h("client"),
    time = h("time"),
    nonce = h("nonce"),
    sig = h("signature");
  const msg = "Invalid client signature or timestamp.";
  check(
    /^[a-z0-9_-]{1,64}$/.test(id) &&
      /^\d+$/.test(time) &&
      Math.abs(now() - Number(time)) <= 300 &&
      /^[a-zA-Z0-9]{32}$/.test(nonce),
    "auth",
    msg,
    403,
  );
  const [c] = await sql<
    Client[]
  >`select * from ixp.clients where id=${id} and active`;
  check(
    c &&
      equal(
        sign(
          unseal<string>("client:" + id, c.secret),
          Buffer.concat([
            Buffer.from([route, id, time, nonce, ""].join("\n")),
            b,
          ]),
        ),
        sig,
      ),
    "auth",
    msg,
    403,
  );
  await limited("client:" + id, 120);
  const used =
    await sql`insert into ixp.nonces values(${id},${nonce},now()+interval '11 minutes') on conflict do nothing returning nonce`;
  check(used.length, "replay", "Duplicate request.", 409);
  const d = decode(b);
  check(d?.origin === c.origin, "origin", "Client origin mismatch.", 403);
  return { c, d };
}
export function verifyWebhook(header: string, b: Buffer, secret: string) {
  const parts = header.split(";").map((p) => p.trim().split("="));
  const timestamps = parts.filter(([k]) => k === "ts"),
    ts = timestamps[0]?.[1];
  check(
    timestamps.length === 1 &&
      /^\d+$/.test(ts) &&
      Math.abs(now() - Number(ts)) <= 5,
    "signature",
    "Invalid webhook timestamp.",
    403,
  );
  const expected = sign(secret, Buffer.concat([Buffer.from(ts + ":"), b]));
  check(
    parts.some(([k, v]) => k === "h1" && equal(expected, v || "")),
    "signature",
    "Invalid webhook signature.",
    403,
  );
}
export function parseOrder(
  d: Urls & {
    order_id: string;
    amount: number;
    currency: string;
    items: {
      name: string;
      description: string;
      quantity: number;
      amount: number;
    }[];
  },
  c: Client,
) {
  const { amount, currency, order_id, callback_url, return_url, cancel_url } =
    d;
  check(
    typeof order_id === "string" &&
      /^[1-9][0-9]{0,19}$/.test(order_id) &&
      Number.isInteger(amount) &&
      amount >= 1 &&
      amount <= 100000000 &&
      currencies.includes(currency),
    "order",
    "Invalid order ID, amount or currency.",
  );
  check(
    [callback_url, return_url, cancel_url].every((u) => validUrl(u, c.origin)),
    "url",
    "Client URL is not on the authorized HTTPS origin.",
    403,
  );
  check(
    callback_url === c.callback,
    "callback",
    "Callback URL differs from the registered endpoint.",
    403,
  );
  check(
    Array.isArray(d.items) && d.items.length >= 1 && d.items.length <= 30,
    "items",
    "Use 1 to 30 actual eligible digital product lines.",
  );
  let sum = 0;
  const items: Line[] = [];
  for (const i of d.items) {
    check(
      typeof i?.name === "string" &&
        typeof i.description === "string" &&
        Number.isInteger(i.quantity) &&
        Number.isInteger(i.amount),
      "items",
      "Invalid line item.",
    );
    const desc = i.description.trim(),
      q = i.quantity,
      a = i.amount;
    check(
      i.name.trim().toLowerCase() === "invoicex" &&
        c.descriptions.includes(desc),
      "product",
      "This gateway accepts only the approved InvoiceX product.",
    );
    check(
      desc &&
        Buffer.byteLength(desc) <= 2000 &&
        q >= 1 &&
        q <= 10000 &&
        a >= q &&
        a <= 100000000,
      "items",
      "Invalid product name, description, quantity or price.",
    );
    sum += a;
    const rem = a % q,
      unit = (a - rem) / q;
    for (const [quantity, price] of [
      [q - rem, unit],
      [rem, unit + 1],
    ])
      if (quantity)
        items.push({
          quantity,
          price: {
            description: "InvoiceX",
            name: "One-time purchase",
            billing_cycle: null,
            tax_mode: "internal",
            quantity: { minimum: quantity, maximum: quantity },
            unit_price: { amount: String(price), currency_code: currency },
            product: {
              name: "InvoiceX",
              description: desc,
              tax_category: c.category,
            },
          },
        });
  }
  check(
    sum === amount && items.length <= 50,
    "totals",
    "Order lines do not match the requested total.",
  );
  const urls = { callback_url, return_url, cancel_url };
  return {
    amount,
    currency,
    order_id,
    items,
    urls,
    fingerprint: hash(JSON.stringify([amount, currency, items, urls])),
  };
}
export function callback(o: Order, secret: string) {
  const ts = String(now()),
    body = JSON.stringify({
      order_id: o.client_order,
      remote_order_id: o.id,
      transaction_id: o.txn,
      amount: o.amount,
      currency: o.currency,
      status: "completed",
    });
  return {
    body,
    headers: {
      "Content-Type": "application/json",
      "X-PRP-Client": o.client,
      "X-PRP-Time": ts,
      "X-PRP-Signature": sign(
        secret,
        ["callback", o.client, ts, body].join("\n"),
      ),
    },
  };
}
