// Usage: node --import tsx ops/paddle/connect-test.ts with a fresh local ix_test database.
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import postgres from "postgres";
import { saveClient, saveConfig } from "../../src/lib/paddle/admin";
import { issueKey, revokeKey, setActive } from "../../src/lib/paddle/connect";
import { hash, sql, site, pay, unseal } from "../../src/lib/paddle/core";
import { handle } from "../../src/lib/paddle/routes";

const rand = () => randomBytes(32).toString("hex");
const store = "https://store.example.com",
  other = "https://shop.example.org",
  old = "https://legacy.example.com";
const form = (origin: string) =>
  new URLSearchParams({
    origin,
    approved: "yes",
    category: "saas",
    descriptions: "InvoiceX Pro",
    config: "1",
  });
function packet(origin: string) {
  return {
    version: 1,
    store_name: "InvoiceX Shop",
    origin,
    site_url: origin + "/shop/",
    callback_url: origin + "/?rest_route=/paddle-client/v1/callback",
  };
}
const url = site + "/?rest_route=/paddle-remote/v1/";
function redeem(
  key: string,
  data: object = packet(store),
  ip = "203.0.113.1",
  base = url,
) {
  return handle(
    new Request(base + "connect", {
      method: "POST",
      headers: {
        "x-real-ip": ip,
        "Content-Type": "application/json; charset=UTF-8",
        Authorization: "Bearer " + key,
      },
      body: JSON.stringify(data),
    }),
    "connect",
  );
}
async function health(
  origin: string,
  id: string,
  secret: string,
  nonce = randomBytes(16).toString("hex"),
) {
  const body = JSON.stringify({ origin }),
    ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", secret)
    .update(["health", id, ts, nonce, body].join("\n"))
    .digest("hex");
  return handle(
    new Request(url + "health", {
      method: "POST",
      headers: {
        "X-PRP-Client": id,
        "X-PRP-Time": ts,
        "X-PRP-Nonce": nonce,
        "X-PRP-Signature": sig,
      },
      body,
    }),
    "health",
  );
}
async function main() {
  const db = new URL(process.env.DATABASE_URL!);
  assert(
    ["127.0.0.1", "localhost"].includes(db.hostname) &&
      db.pathname === "/ix_test",
  );
  delete process.env.VERCEL_ENV;
  process.env.PADDLE_REMOTE_ENABLED = "true";
  process.env.PADDLE_REMOTE_KEY = randomBytes(32).toString("base64");
  globalThis.fetch = async (u, init) => {
    assert.equal(
      String(u),
      "https://sandbox-api.paddle.com/settings/checkout-url",
    );
    assert.equal(init?.method, "GET");
    return Response.json({ data: { default_url: pay } });
  };
  const one = postgres(db.href, { max: 1 });
  const legacy = rand();
  try {
    await one.file("ops/paddle/001.sql");
    await saveConfig(
      new URLSearchParams({
        mode: "sandbox",
        revision: "0",
        token: "test_" + rand(),
        webhook: rand(),
        key: rand(),
      }),
    );
    await saveClient(
      new URLSearchParams({
        ...Object.fromEntries(form(old)),
        id: "old",
        name: "Legacy",
        callback: packet(old).callback_url,
        active: "yes",
        secret: legacy,
        revision: "0",
      }),
    );
    const before = await sql`select * from ixp.clients where id='old'`;
    await one.file("ops/paddle/003-connect.sql");
    assert.deepEqual(
      await sql`select * from ixp.clients where id='old'`,
      before,
    );
  } finally {
    await one.end();
  }
  assert.equal((await health(old, "old", legacy)).status, 200);
  await assert.rejects(issueKey(form(old)), /already registered/);
  for (const invalid of [
    "http://store.example.com",
    "https://store.example.com/path",
    "https://user@store.example.com",
    "https://127.0.0.1",
    "https://localhost",
    "https://a.example.com:8443",
  ])
    await assert.rejects(issueKey(form(invalid)));
  for (const field of ["approved", "category", "descriptions"]) {
    const f = form(store);
    f.delete(field);
    await assert.rejects(issueKey(f));
  }
  const expired = await issueKey(form(store));
  await sql`update ixp.connection_keys set issued_at=now()-interval '16 min',expires_at=now()-interval '1 min'`;
  assert.equal((await redeem(expired.key)).status, 403);
  const revoked = await issueKey(form(store));
  const [record] =
    await sql`select * from ixp.connection_keys where key_hash=${hash(revoked.key)}`;
  assert(!JSON.stringify(record).includes(revoked.key));
  await revokeKey(record.id);
  assert.equal((await redeem(revoked.key)).status, 403);
  const replaced = await issueKey(form(store));
  const { key } = await issueKey(form(store));
  assert(/^prpc_connect_[0-9a-f]{64}$/.test(key));
  for (const bad of [
    "",
    replaced.key,
    "prpc_connect_" + rand(),
    key.toUpperCase(),
    key + "0",
  ])
    assert.equal((await redeem(bad)).status, 403);
  assert.equal((await redeem(key, packet(other))).status, 403);
  assert.equal(
    (
      await redeem(
        key,
        packet(store),
        "203.0.113.1",
        url.replace("https:", "http:"),
      )
    ).status,
    403,
  );
  for (const d of [
    { version: "1" },
    { store_name: "<script>" },
    { site_url: other },
    { callback_url: store + ".bad.com/pay" },
    { callback_url: store + "/x#y" },
    { callback_url: store + "@example.org/callback" },
    { origin: "http://store.example.com" },
  ]) {
    const r = await redeem(key, { ...packet(store), ...d });
    assert(r.status === 400 || r.status === 403);
    assert(!(await r.text()).includes(key));
  }
  console.log(
    "PASS legacy client, approvals, HTTPS, replacements, revocation, expiry, invalid tokens, type and origin checks",
  );
  // Simulate an insert failure between key lookup and consumption.
  await sql`alter table ixp.clients add constraint reject_fixture check (name <> 'InvoiceX Shop')`;
  assert.equal((await redeem(key)).status, 503);
  await sql`alter table ixp.clients drop constraint reject_fixture`;
  assert.equal(
    (
      await sql`select consumed_at from ixp.connection_keys where key_hash=${hash(key)}`
    )[0].consumed_at,
    null,
  );
  const concurrent = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      redeem(key, packet(store), "198.51.100." + i),
    ),
  );
  assert.equal(concurrent.filter((r) => r.status === 200).length, 1);
  assert.equal(concurrent.filter((r) => r.status === 403).length, 5);
  const good = concurrent.find((r) => r.ok)!;
  assert.equal(good.headers.get("cache-control"), "no-store");
  assert(good.headers.get("content-type")?.startsWith("application/json"));
  const x = await good.json();
  assert.deepEqual(Object.keys(x).sort(), [
    "callback_url",
    "client_id",
    "ok",
    "origin",
    "shared_secret",
    "version",
  ]);
  assert(
    x.ok === true &&
      x.version === 1 &&
      x.origin === store &&
      x.callback_url === packet(store).callback_url,
  );
  assert(
    /^[a-z0-9_-]{1,64}$/.test(x.client_id) &&
      /^[a-f0-9]{64}$/.test(x.shared_secret),
  );
  assert.equal((await redeem(key)).status, 403);
  await assert.rejects(issueKey(form(store)), /already registered/);
  const [client] = await sql`select * from ixp.clients where id=${x.client_id}`;
  assert(!JSON.stringify(client).includes(x.shared_secret));
  assert.equal(unseal("client:" + x.client_id, client.secret), x.shared_secret);
  assert.equal(client.category, "saas");
  assert.deepEqual(client.descriptions, ["InvoiceX Pro"]);
  const z = await issueKey(form(other));
  const y = await (await redeem(z.key, packet(other))).json();
  assert(
    y.ok && x.client_id !== y.client_id && x.shared_secret !== y.shared_secret,
  );
  const nonce = rand().slice(0, 32);
  assert.equal(
    (await health(store, x.client_id, x.shared_secret, nonce)).status,
    200,
  );
  assert.equal(
    (await health(store, x.client_id, x.shared_secret, nonce)).status,
    409,
  );
  assert.equal((await health(other, y.client_id, x.shared_secret)).status, 403);
  assert.equal((await health(other, y.client_id, y.shared_secret)).status, 200);
  const flags = new URLSearchParams({
    id: x.client_id,
    active: "no",
    revision: "1",
  });
  await setActive(flags);
  assert.equal((await health(store, x.client_id, x.shared_secret)).status, 403);
  await assert.rejects(issueKey(form(store)), /already registered/);
  flags.set("active", "yes");
  flags.set("revision", "2");
  await setActive(flags);
  assert.equal((await health(store, x.client_id, x.shared_secret)).status, 200);
  assert.equal((await sql`select count(*)::int n from ixp.clients`)[0].n, 3);
  assert.equal((await sql`select count(*)::int n from ixp.orders`)[0].n, 0);
  const ip = "192.0.2.91";
  await sql`insert into ixp.limits values(${hash("connect:ip:" + ip)},floor(extract(epoch from now())/60),30)`;
  assert.equal((await redeem(key, packet(store), ip)).status, 429);
  console.log(
    "PASS rollback, six-way redemption race, exact JSON, independent stores, health, replay, enable/disable and rate limiting",
  );
}
main().finally(() => sql.end());
