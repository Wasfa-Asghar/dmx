import {
  check,
  tag,
  tid,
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
// Store identity remains stable when the common secret is rotated.
const sharedID = (origin: string) => "ixs_" + hash(origin).slice(0, 40);
const callbackPath = "/?rest_route=/invoicex/v1/paid";
const isShared = (c: Client) =>
  ["shared-v1", "shared-v2", "shared-pending"].includes(c.secret);

function scope(origin: string) {
  const key = process.env.PADDLE_REMOTE_SHARED_SECRET || "";
  const description = process.env.PADDLE_REMOTE_DESCRIPTION?.trim() || "";
  const category = process.env.PADDLE_REMOTE_TAX_CATEGORY || "";
  check(
    /^[a-f0-9]{64}$/.test(key) &&
      !/^0+$/.test(key) &&
      ["standard", "saas"].includes(category) &&
      description &&
      Buffer.byteLength(description) <= 2000 &&
      !/[<>\x00-\x1f\x7f]/.test(description),
    "config",
    "Shared checkout is not configured.",
    503,
  );
  check(
    typeof origin === "string" &&
      validUrl(origin + "/", origin) &&
      origin.length <= 260 &&
      new URL(origin).origin === origin &&
      new URL(origin).hostname
        .split(".")
        .every(
          (l) => l.length <= 63 && !l.startsWith("-") && !l.endsWith("-"),
        ) &&
      !/\.(?:localhost|internal|invalid|test|onion|home|lan|arpa)$/.test(
        origin,
      ),
    "origin",
    "Unauthorized store.",
    403,
  );
  return { key, category, description, callback: origin + callbackPath };
}

export function signingKey(c: Client) {
  if (!isShared(c)) return unseal<string>("client:" + c.id, c.secret);
  const config = scope(c.origin);
  // Retain explicit origin restrictions for pre-approval shared clients only.
  if (c.secret === "shared-v1")
    check(
      (process.env.PADDLE_REMOTE_ORIGINS || "")
        .split(",")
        .map((x) => x.trim())
        .includes(c.origin),
      "origin",
      "Store no longer authorized.",
      403,
    );
  check(
    c.id === sharedID(c.origin) && c.callback === config.callback,
    "scope",
    "Store configuration changed.",
    403,
  );
  return config.key;
}

// Health is the only enrollment path. A repeated request never overwrites
// a decision. New stores remain inactive until the admin verifies the site.
async function sharedStore(
  origin: string,
  route: string,
  installation: unknown,
) {
  const id = sharedID(origin);
  const { category, description, callback } = scope(origin);
  const hasProof =
    typeof installation === "string" && /^[a-f0-9]{64}$/.test(installation);
  if (route === "health" && hasProof) {
    await sql`insert into ixp.clients(id,name,origin,callback,category,descriptions,secret,secret_tag,active)
      select ${id},${new URL(origin).hostname},${origin},${callback},${category},${JSON.stringify([description])}::jsonb,'shared-pending',${tag("store:" + origin)},false
      where not exists(select 1 from ixp.clients where origin=${origin})
      on conflict(id) do nothing`;
  }
  const [c] = await sql<
    (Client & { secret_tag: string })[]
  >`select * from ixp.clients where id=${id}`;
  check(
    c && isShared(c) && c.origin === origin && c.callback === callback,
    "origin",
    "Unknown store. Save the latest plugin settings first.",
    403,
  );
  if (c.secret === "shared-pending") {
    check(
      route === "health" && hasProof && !c.active,
      "pending",
      "Store approval required.",
      403,
    );
  } else {
    check(c.active, "origin", "Store disabled.", 403);
    signingKey(c);
    if (c.secret === "shared-v2") {
      // The independently verified store returned only a digest, never its proof.
      check(
        hasProof && equal(hash(installation), c.secret_tag),
        "auth",
        "Store verification failed.",
        403,
      );
    }
  }
  return { ...c, category, descriptions: [description] };
}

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
  const d = decode(b);
  const signed = (key: string) =>
    equal(
      sign(
        key,
        Buffer.concat([
          Buffer.from([route, id, time, nonce, ""].join("\n")),
          b,
        ]),
      ),
      sig,
    );
  let c: Client;
  if (typeof d?.origin === "string" && id === sharedID(d.origin)) {
    const cfg = scope(d.origin);
    check(signed(cfg.key), "auth", msg, 403);
    if (route === "order") {
      check(
        d.product === "InvoiceX" &&
          d.items === undefined &&
          Number.isInteger(d.quantity) &&
          d.quantity >= 1 &&
          d.quantity <= 10000,
        "product",
        "Only genuine InvoiceX orders are eligible.",
      );
      check(
        d.callback_url === cfg.callback,
        "callback",
        "Unexpected callback URL.",
        403,
      );
      d.items = [
        {
          name: d.product,
          quantity: d.quantity,
          amount: d.amount,
          description: cfg.description,
        },
      ];
    }
    await limited("client:" + id, 120);
    c = await sharedStore(d.origin, route, d.installation);
  } else {
    const [legacy] = await sql<
      Client[]
    >`select * from ixp.clients where id=${id} and active`;
    check(
      legacy && !isShared(legacy) && signed(signingKey(legacy)),
      "auth",
      msg,
      403,
    );
    c = legacy;
    await limited("client:" + id, 120);
  }
  const used =
    await sql`insert into ixp.nonces values(${id},${nonce},now()+interval '11 minutes') on conflict do nothing returning nonce`;
  check(used.length, "replay", "Duplicate request.", 409);

  check(d?.origin === c.origin, "origin", "Client origin mismatch.", 403);
  return { c, d };
}
// All stores know the same HMAC key. A store therefore independently
// confirms a callback over HTTPS using its locally saved checkout identifiers.
export async function confirmed(
  c: Client,
  d: Record<string, unknown>,
  mode: string,
) {
  check(
    isShared(c) &&
      typeof d.transaction_id === "string" &&
      tid.test(d.transaction_id),
    "confirmation",
    "Unknown payment.",
    404,
  );
  const [o] = await sql<
    Order[]
  >`select client_order,id,amount,currency from ixp.orders
    where client=${c.id} and txn=${d.transaction_id} and mode=${mode}
    and state='completed' and verified is not null and paddle_status='completed'`;
  check(
    o &&
      o.id === d.remote_order_id &&
      o.client_order === d.order_id &&
      o.currency === d.currency &&
      o.amount === d.amount &&
      d.status === "completed",
    "confirmation",
    "Payment has not been verified.",
    409,
  );
  return { ok: true, verified: true };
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
