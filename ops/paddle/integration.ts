// Run only against a new, disposable local database, without production environment variables.
import assert from "node:assert/strict";
import { randomBytes, createHmac, createHash } from "node:crypto";
import postgres from "postgres";
import {
  pay,
  sql,
  site,
  now,
  type Order,
  type Client,
} from "../../src/lib/paddle/core";
import { lookup } from "../../src/lib/paddle/checkout";
import { handle } from "../../src/lib/paddle/routes";
import { saveClient, saveConfig } from "../../src/lib/paddle/admin";
import { run } from "../../src/lib/paddle/worker";
import { routable } from "../../src/lib/paddle/delivery";
import { callback } from "../../src/lib/paddle/protocol";
import { GET as go } from "../../src/app/api/paddle/return/route";
import type { Transaction } from "../../src/lib/paddle/paddle";

const gen = () => randomBytes(24).toString("hex");
const hmac = (key: string, text: string) =>
  createHmac("sha256", key).update(text).digest("hex");
const secret = gen(),
  second = gen(),
  webhook = gen(),
  token = "test_" + gen(),
  key = gen();
const origin = "https://store.example.com",
  cb = origin + "/?rest_route=/client/callback";
const order = {
  origin,
  order_id: "98765432101234567890",
  amount: 1001,
  currency: "USD",
  callback_url: cb,
  return_url: origin + "/thanks?key=private",
  cancel_url: origin + "/pay",
  items: [
    {
      name: "InvoiceX",
      description: "InvoiceX desktop license",
      quantity: 3,
      amount: 1001,
    },
  ],
};
const txs = new Map<string, Transaction>();
let creates = 0,
  timeout = false,
  ev = 0;
function mock(live = false) {
  globalThis.fetch = async (url, init) => {
    assert(
      String(url).startsWith(
        live ? "https://api.paddle.com/" : "https://sandbox-api.paddle.com/",
      ),
    );
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer " + (live ? "pdl_live_apikey_" : "") + key,
    );
    if (String(url).endsWith("checkout-url"))
      return Response.json({ data: { default_url: pay } });
    if (init?.method !== "POST")
      return Response.json({ data: txs.get(String(url).split("/").pop()!) });
    ++creates;
    if (timeout) throw Error("ambiguous");
    const p = JSON.parse(String(init.body));
    assert(!String(init.body).includes(order.order_id));
    assert.deepEqual(Object.keys(p.custom_data).sort(), [
      "invoice_reference",
      "remote_order_id",
    ]);
    const id = "txn_" + String(creates).padStart(26, "0");
    const t: Transaction = {
      ...p,
      id,
      status: "draft",
      checkout: { url: pay + "?_ptxn=" + id },
      details: {
        totals: {
          subtotal: "1001",
          tax: "0",
          discount: "0",
          total: "1001",
          grand_total: "1001",
          credit: "0",
          balance: "1001",
          currency_code: p.currency_code,
        },
        line_items: [],
      },
    };
    t.items.forEach(({ quantity, price }, i) => {
      price.id = "pri_" + String(i).padStart(26, "0");
      price.product_id = "pro_" + String(i).padStart(26, "0");
      t.details.line_items.push({
        quantity,
        price_id: price.id,
        product: { ...p.items[i].price.product, id: price.product_id },
        totals: {
          total: String(quantity * Number(price.unit_price.amount)),
          discount: "0",
        },
      });
    });
    txs.set(id, t);
    return Response.json({ data: t });
  };
}
function post(
  d: object = order,
  op = "order",
  id = "a",
  s = secret,
  nonce = randomBytes(16).toString("hex"),
  ts = String(now()),
) {
  const body = JSON.stringify(d, null, 2);
  const signature = hmac(s, [op, id, ts, nonce, body].join("\n"));
  return handle(
    new Request(site + "/?rest_route=/paddle-remote/v1/" + op, {
      method: "POST",
      body,
      headers: {
        "X-PRP-Client": id,
        "X-PRP-Time": ts,
        "X-PRP-Nonce": nonce,
        "X-PRP-Signature": signature,
      },
    }),
    op,
  );
}
function hook(
  txn: string,
  event_type = "transaction.completed",
  n = ++ev,
  s = webhook,
  ts = now(),
) {
  const body = JSON.stringify({
    event_id: "evt_" + String(n).padStart(26, "0"),
    event_type,
    occurred_at: new Date().toISOString(),
    data: event_type.startsWith("adjustment")
      ? { transaction_id: txn, id: "adj_123", action: "refund" }
      : { id: txn },
  });
  return handle(
    new Request(site + "/wp-json/paddle-remote/v1/webhook", {
      method: "POST",
      body,
      headers: {
        "Paddle-Signature":
          "ts=" + ts + ";h1=old;h1=" + hmac(s, ts + ":" + body),
      },
    }),
    "webhook",
  );
}
async function ok(r: Promise<Response>) {
  const res = await r,
    body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}
function complete(id: string) {
  const t = txs.get(id)!;
  t.status = "completed";
  t.invoice_number = "INV-101";
  Object.assign(t.details.totals, {
    tax: "167",
    subtotal: "834",
    balance: "0",
  });
  return t;
}
const get = async (id: string) =>
  (await sql<Order[]>`select * from ixp.orders where txn=${id}`)[0];
async function main() {
  const db = new URL(process.env.DATABASE_URL!);
  assert(
    ["127.0.0.1", "localhost"].includes(db.hostname) &&
      db.pathname === "/ix_test",
  );
  process.env.PADDLE_REMOTE_ENABLED = "true";
  process.env.PADDLE_REMOTE_KEY = randomBytes(32).toString("base64");
  delete process.env.PADDLE_REMOTE_LIVE;
  const one = postgres(db.href, { max: 1 });
  try {
    await one.file("ops/paddle/001.sql");
    if (process.argv.includes("--live-fixture"))
      await one.file("ops/paddle/002-live.sql");
  } finally {
    await one.end();
  }
  const f = new URLSearchParams({
    mode: "sandbox",
    revision: "0",
    key,
    webhook,
    token,
  });
  if (!process.argv.includes("--live-fixture")) await saveConfig(f);
  f.set("mode", "live");
  await assert.rejects(saveConfig(f), /locked/);
  const client = (id: string, s: string) =>
    new URLSearchParams({
      id,
      name: "Shop " + id,
      origin,
      callback: cb,
      active: "yes",
      category: "standard",
      descriptions: order.items[0].description,
      approved: "yes",
      secret: s,
      revision: "0",
      config: "1",
    });
  if (process.argv.includes("--shared")) {
    const shared = randomBytes(32).toString("hex");
    const other = "https://other.example.com";
    const sharedId = (o: string) =>
      "ixs_" + createHash("sha256").update(o).digest("hex").slice(0, 40);
    const id = sharedId(origin);
    const proof = randomBytes(32).toString("hex"),
      otherProof = randomBytes(32).toString("hex");
    const fingerprint = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    const sharedOrder = (o: string) => ({
      installation: o === origin ? proof : otherProof,
      origin: o,
      product: "InvoiceX",
      quantity: 3,
      amount: 1001,
      currency: "USD",
      order_id: "12",
      return_url: o + "/thanks",
      cancel_url: o + "/cancel",
      callback_url: o + "/?rest_route=/invoicex/v1/paid",
    });
    const body = sharedOrder(origin);
    const send = (d: object, op = "order", key = shared, n?: string) =>
      post(d, op, id, key, n);
    mock();
    assert.equal((await send(body)).status, 503);
    Object.assign(process.env, {
      PADDLE_REMOTE_SHARED_SECRET: shared,

      PADDLE_REMOTE_TAX_CATEGORY: "saas",
      PADDLE_REMOTE_DESCRIPTION: order.items[0].description,
    });
    delete process.env.PADDLE_REMOTE_ORIGINS;
    assert.equal((await send(body, "connect")).status, 404);
    const health = { origin, installation: proof };
    assert.equal((await send(health, "health", second)).status, 403);
    for (const origin of [
      "http://wrong.example.com",
      "https://127.0.0.1",
      "https://example.com/path",
      "https://a.internal",
      "https://a.local",
      "https://a.example.com:1234",
      "https://a.example.com/",
    ]) {
      assert.equal(
        (
          await post(
            { origin, installation: proof },
            "health",
            sharedId(origin),
            shared,
          )
        ).status,
        403,
      );
    }
    assert.equal((await send(body)).status, 403);
    assert.equal((await send({ origin }, "health")).status, 403);
    assert.equal((await send(body, "order", second)).status, 403);
    const bad = "https://unauthorized.example.com";
    assert.equal(
      (await post(sharedOrder(bad), "order", sharedId(bad), shared)).status,
      403,
    );
    assert.equal((await send({ ...body, product: "Other" })).status, 400);
    assert.equal(
      (await send({ ...body, callback_url: origin + "/elsewhere" })).status,
      403,
    );
    assert.equal((await sql`select * from ixp.clients`).length, 0);
    const nonce = gen().slice(0, 32);
    const race = await Promise.all(
      [1, 2].map(() => send(health, "health", shared, nonce)),
    );
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
    const pending = await ok(send(health, "health"));
    assert.equal(pending.approval, "pending");
    assert.equal(pending.payments_available, false);
    assert.equal((await send(body)).status, 403);
    assert.equal(
      (await send({ ...body, status: "completed" }, "confirm")).status,
      403,
    );
    assert.equal(creates, 0);
    const records = await sql`select * from ixp.clients`;
    assert.equal(records.length, 1);
    assert.equal(records[0].active, false);
    assert(!JSON.stringify(records).includes(proof));
    assert.equal(
      (
        await ok(
          post(
            { origin: other, installation: otherProof },
            "health",
            sharedId(other),
            shared,
          ),
        )
      ).approval,
      "pending",
    );
    // The HTTPS verification and CSRF-protected action are tested by the HTTP suite.
    const approve = async (
      store: string,
      pin: string,
    ) => sql`update ixp.clients set active=true,revision=revision+1,secret='shared-v2',secret_tag=${fingerprint(pin)}
      where id=${sharedId(store)} and secret='shared-pending' and not active returning id`;
    assert.equal((await approve(origin, proof)).length, 1);
    assert.equal((await approve(origin, proof)).length, 0);
    assert.equal(
      (await send({ ...body, installation: otherProof })).status,
      403,
    );
    assert.equal(
      (await send({ ...body, installation: fingerprint(proof) })).status,
      403,
    );
    const connected = await ok(send(health, "health"));
    assert.equal(connected.approval, "approved");
    assert.equal(connected.payments_available, true);
    assert.equal(
      (await post(sharedOrder(other), "order", sharedId(other), shared)).status,
      403,
    );
    assert.equal((await approve(other, otherProof)).length, 1);
    console.log(
      "PASS automatic submission, admin-only activation, domain proof, pending order block, separate shops",
    );
    assert.equal(
      (await send({ ...body, return_url: other + "/success" })).status,
      403,
    );
    assert.equal(
      (await send({ ...body, cancel_url: origin + "@evil.example.com/" }))
        .status,
      403,
    );
    const a = await ok(send(body));
    assert.equal(a.remote_order_id, 1001);
    const t = a.transaction_id;
    assert.equal((await ok(send(body))).transaction_id, t);
    assert.equal((await send({ ...body, amount: 1200 })).status, 409);
    assert.equal(creates, 1);
    const b = await ok(
      post(
        { ...sharedOrder(other), currency: "EUR" },
        "order",
        sharedId(other),
        shared,
      ),
    );
    assert.equal(b.remote_order_id, 1002);
    assert.equal((await get(b.transaction_id)).currency, "EUR");
    assert.equal((await get(t)).items[0].price.product.tax_category, "saas");
    const request = {
      origin,
      installation: proof,
      order_id: "12",
      remote_order_id: 1001,
      transaction_id: t,
      amount: 1001,
      currency: "USD",
      status: "completed",
    };
    assert.equal((await send(request, "confirm")).status, 409);
    complete(t);
    await ok(hook(t));
    await ok(hook(t));
    let count = 0;
    await run(async (o, c) => {
      const packet = callback(o, shared);
      assert.equal(
        packet.headers["X-PRP-Signature"],
        hmac(
          shared,
          ["callback", id, packet.headers["X-PRP-Time"], packet.body].join(
            "\n",
          ),
        ),
      );
      assert.deepEqual(
        { origin, installation: proof, ...JSON.parse(packet.body) },
        request,
      );
      assert.equal((await ok(send(request, "confirm"))).verified, true);
      assert.equal(
        (await send({ ...request, amount: 1 }, "confirm")).status,
        409,
      );
      assert.equal(
        (
          await post(
            { ...request, origin: other, installation: otherProof },
            "confirm",
            sharedId(other),
            shared,
          )
        ).status,
        409,
      );
      count++;
      return "Delivered";
    });
    assert.equal(count, 1);
    const success = await go(
      new Request(site + "/api/paddle/return?_ptxn=" + t),
    );
    assert.equal(success.headers.get("location"), body.return_url);
    await sql`update ixp.clients set active=false,revision=revision+1 where id=${id}`;
    assert.equal((await send(request, "confirm")).status, 403);
    assert.equal((await send(health, "health")).status, 403);
    assert.equal((await send(body)).status, 403);
    assert.equal(await lookup(t), null);
    assert.equal(
      (await sql`select active from ixp.clients where id=${id}`)[0].active,
      false,
    );
    const old = "https://legacy.example.com",
      oldID = sharedId(old);
    await sql`insert into ixp.clients(id,name,origin,callback,category,descriptions,secret,secret_tag,active)
      values(${oldID},'legacy',${old},${old + "/?rest_route=/invoicex/v1/paid"},'saas','["InvoiceX"]','shared-v1','legacy',true)`;
    assert.equal(
      (await post({ origin: old }, "health", oldID, shared)).status,
      403,
    );
    process.env.PADDLE_REMOTE_ORIGINS = old;
    assert.equal(
      (await post({ origin: old }, "health", oldID, shared)).status,
      200,
    );
    assert(
      !JSON.stringify(await sql`select * from ixp.clients`).includes(shared),
    );
    console.log(
      "PASS shared secret, scope, HMAC, nonce race, callbacks, verified receipts, multi-site order deduplication, redirect and disabled stores",
    );
    return;
  }
  await saveClient(client("a", secret));
  await saveClient(client("b", second));
  await assert.rejects(saveClient(client("c", secret)));
  if (process.argv.includes("--live-fixture")) {
    // Match the Live HTTP contract with a fake transport. No external requests.
    const liveKey = "pdl_live_apikey_" + key,
      liveHook = "pdl_ntfset_" + webhook;
    Object.assign(process.env, {
      VERCEL_ENV: "preview",
      PADDLE_REMOTE_LIVE: "true",
      PADDLE_LIVE_API_KEY: liveKey,
      PADDLE_LIVE_CLIENT_TOKEN: "live_" + gen(),
      PADDLE_LIVE_WEBHOOK_SECRET: liveHook,
    });
    mock(true);
    assert.equal((await post({ origin }, "health")).status, 503);
    process.env.VERCEL_ENV = "production";
    await assert.rejects(saveConfig(f), /Vercel/);
    delete process.env.PADDLE_LIVE_API_KEY;
    assert.equal((await post({ origin }, "health")).status, 503);
    process.env.PADDLE_LIVE_API_KEY = liveKey;
    assert.equal((await ok(post({ origin }, "health"))).mode, "live");
    assert.equal((await post()).status, 503);
    assert.equal(creates, 0);
    assert.deepEqual(
      await sql`select id from ixp.orders`.then((r) => Array.from(r)),
      [],
    );
    await sql`update ixp.live_gate set pilot_client='a',pilot_order=${order.order_id},pilot_amount=1001,pilot_currency='USD',pilot_until=now()+interval '5 minutes'`;
    assert.equal((await post()).status, 503);
    await sql`update ixp.settings set tested_at=now()`;
    assert.equal((await post({ ...order, currency: "EUR" })).status, 503);
    assert.equal((await post({ ...order, order_id: "33" })).status, 503);
    await ok(post({ origin }, "health", "b", second));
    assert.equal((await post(order, "order", "b", second)).status, 503);
    const result = await ok(post());
    const t = result.transaction_id;
    assert.equal((await ok(post())).transaction_id, t);
    assert.equal(creates, 1);
    assert.equal((await lookup(t))?.o.state, "pending");
    await sql`update ixp.live_gate set pilot_until=now()-interval '1 minute'`;
    await assert.rejects(lookup(t), /unavailable/);
    await sql`update ixp.live_gate set sales_open=true`;
    assert.equal((await post({ ...order, order_id: "33" })).status, 503);
    complete(t);
    assert.equal((await hook(t)).status, 403);
    await ok(hook(t, undefined, 101, liveHook));
    let delivered = 0;
    await run(async (o, c) => {
      assert.equal(c.id, "a");
      const packet = callback(o, secret);
      assert.equal(
        packet.headers["X-PRP-Signature"],
        hmac(
          secret,
          "callback\na\n" + packet.headers["X-PRP-Time"] + "\n" + packet.body,
        ),
      );
      delivered++;
      return "Delivered";
    });
    assert.equal(delivered, 1);
    assert((await get(t)).delivered);
    await ok(post({ ...order, order_id: "33" }));
    assert.equal(creates, 2);
    assert.equal(
      (await sql`select credentials from ixp.settings`)[0].credentials,
      null,
    );
    console.log(
      "PASS simulated Live host, Production isolation, closed gate, exact pilot, signed webhook, callback and release checks",
    );
    return;
  }
  const [{ credentials }] = await sql`select credentials from ixp.settings`;
  assert(!credentials.includes(key));
  assert(
    !routable("127.0.0.1") &&
      !routable("169.254.169.254") &&
      !routable("10.3.2.1") &&
      !routable("::1") &&
      routable("8.8.8.8"),
  );
  mock();
  assert.equal((await ok(post({ origin }, "health"))).mode, "sandbox");
  assert.equal((await post(order, "order", "a", second)).status, 403);
  assert.equal(
    (await post(order, "order", "a", secret, undefined, String(now() - 301)))
      .status,
    403,
  );
  const n = gen().slice(0, 32);
  const duplicate = await Promise.all(
    [1, 2].map(() => post({ origin }, "health", "a", secret, n)),
  );
  assert.deepEqual(duplicate.map((x) => x.status).sort(), [200, 409]);
  assert.equal(
    (await post({ ...order, return_url: origin + ".bad.example/" })).status,
    403,
  );
  assert.equal(
    (await post({ ...order, callback_url: origin + "/other" })).status,
    403,
  );
  assert.equal((await post({ ...order, amount: 1000 })).status, 400);
  assert.equal((await post({ ...order, amount: 10.01 })).status, 400);
  assert.equal(
    (
      await post({
        ...order,
        items: [{ ...order.items[0], description: "Other" }],
      })
    ).status,
    400,
  );
  console.log(
    "PASS configuration, HTTPS destinations, HMAC, replay race, validation",
  );
  const first = await ok(post()),
    id = first.transaction_id;
  assert.equal(first.remote_order_id, 1001);
  assert.equal(first.checkout_url, pay + "?_ptxn=" + id);
  assert.deepEqual(
    txs.get(id)!.items.map((i) => [i.quantity, i.price.unit_price.amount]),
    [
      [1, "333"],
      [2, "334"],
    ],
  );
  assert.deepEqual(await ok(post()), first);
  assert.equal((await post({ ...order, currency: "EUR" })).status, 409);
  const other = await ok(
    post({ ...order, currency: "GBP" }, "order", "b", second),
  );
  assert.equal(other.remote_order_id, 1002);
  await Promise.all(
    [1, 2, 3, 4].map(() => post({ ...order, order_id: "44", currency: "EUR" })),
  );
  assert.equal(creates, 3);
  const ret = (arg: string) =>
    go(new Request(site + "/api/paddle/return?_ptxn=" + id + arg));
  assert.equal(
    (await ret("&cancel=1")).headers.get("location"),
    order.cancel_url,
  );
  assert.equal((await ok(ret("&poll=1"))).ready, false);
  console.log(
    "PASS distinct stores, concurrent orders, exact discounted split, cancel and resume",
  );
  complete(id);
  let calls = 0;
  async function deliver(o: Order, c: Client) {
    assert.equal(c.id, "a");
    const packet = callback(o, secret);
    assert.equal(
      packet.headers["X-PRP-Signature"],
      hmac(
        secret,
        "callback\na\n" + packet.headers["X-PRP-Time"] + "\n" + packet.body,
      ),
    );
    assert.deepEqual(JSON.parse(packet.body), {
      order_id: order.order_id,
      remote_order_id: 1001,
      transaction_id: id,
      amount: 1001,
      currency: "USD",
      status: "completed",
    });
    return ++calls === 1 ? "HTTP 503" : "Delivered";
  }
  await sql`update ixp.orders set due=now() where txn=${id}`;
  await run(deliver);
  assert.equal(calls, 0);
  assert.equal((await hook(id, undefined, 77, secret)).status, 403);
  assert.equal(
    (await hook(id, undefined, 77, webhook, now() - 20)).status,
    403,
  );
  await Promise.all([ok(hook(id, undefined, 77)), ok(hook(id, undefined, 77))]);
  assert.equal((await sql`select * from ixp.events`).length, 1);
  await Promise.all([run(deliver), run(deliver)]);
  assert.equal(calls, 1);
  assert.equal((await get(id)).delivered, null);
  assert.equal((await ok(ret("&poll=1"))).ready, false);
  await sql`update ixp.orders set due=now() where txn=${id}`;
  await run(deliver);
  assert.equal(calls, 2);
  assert.equal((await get(id)).invoice, "INV-101");
  assert.equal((await ret("")).headers.get("location"), order.return_url);
  await ok(hook(id, "transaction.payment_failed"));
  await run(deliver);
  assert.equal((await get(id)).state, "completed");
  assert.equal(calls, 2);
  await ok(hook(id, "adjustment.updated"));
  await ok(hook(id, "adjustment.created"));
  assert.equal((await get(id)).state, "review");
  assert((await get(id)).verified);
  console.log(
    "PASS webhook gating, tax-inclusive total, duplicate events, leased retry, success redirect, adjustment hold",
  );
  const b = other.transaction_id;
  await ok(hook(b, "transaction.payment_failed"));
  await run(deliver);
  assert.equal((await get(b)).state, "failed");
  txs.get(b)!.status = "canceled";
  await ok(hook(b, "transaction.canceled"));
  await run(deliver);
  assert.equal((await get(b)).state, "canceled");
  for (const [i, mutate] of [
    (t: Transaction) => {
      t.details.totals.grand_total = "999";
    },
    (t: Transaction) => {
      t.currency_code = "EUR";
    },
    (t: Transaction) => {
      t.items[0].quantity = 5;
    },
    (t: Transaction) => {
      t.details.line_items[0].product.name = "Other";
    },
    (t: Transaction) => {
      t.custom_data.invoice_reference = "wrong";
    },
  ].entries()) {
    const { transaction_id: x } = await ok(
      post({ ...order, order_id: String(70 + i) }),
    );
    mutate(complete(x));
    await ok(hook(x));
    await run(deliver);
    assert.equal((await get(x)).state, "review");
    assert.equal(calls, 2);
  }
  timeout = true;
  const before = creates;
  assert.equal((await post({ ...order, order_id: "100" })).status, 502);
  assert.equal((await post({ ...order, order_id: "100" })).status, 409);
  assert.equal(creates, before + 1);
  const rotate = client("a", gen());
  rotate.set("revision", "1");
  await saveClient(rotate);
  assert.equal((await post({ origin }, "health")).status, 403);
  await ok(post({ origin }, "health", "a", rotate.get("secret")!));
  rotate.set("revision", "2");
  rotate.delete("active");
  await saveClient(rotate);
  assert.equal(
    (await post({ origin }, "health", "a", rotate.get("secret")!)).status,
    403,
  );
  console.log("PASS secret rotation and store deactivation");
  console.log(
    "PASS failed and canceled payments, five reconciliation mismatches, ambiguous creation lock",
  );
}
main().finally(() => sql.end());
