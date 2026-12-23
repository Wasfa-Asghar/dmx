import {
  createHash,
  createHmac,
  timingSafeEqual,
  randomBytes,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { db } from "@/db";
export const sql = db.$client;
export const site = "https://invoicex.store",
  pay = site + "/paddle-remote-pay/",
  webhook = site + "/wp-json/paddle-remote/v1/webhook";
export const tid = /^txn_[a-z0-9]{26}$/;
export type Credentials = { key: string; token: string; webhook: string };
export type Settings = Credentials & { mode: string; revision: number };
export type Client = {
  id: string;
  name: string;
  origin: string;
  callback: string;
  category: string;
  descriptions: string[];
  active: boolean;
  secret: string;
  revision: number;
  connected: string | null;
};
export type Urls = {
  callback_url: string;
  return_url: string;
  cancel_url: string;
};
export type Line = {
  quantity: number;
  price: {
    name: string;
    description: string;
    billing_cycle: null;
    tax_mode: string;
    quantity: { minimum: number; maximum: number };
    unit_price: { amount: string; currency_code: string };
    product: { name: string; description: string; tax_category: string };
  };
};
export type Order = {
  id: number;
  client: string;
  client_order: string;
  mode: string;
  amount: number;
  currency: string;
  items: Line[];
  urls: string;
  state: string;
  txn: string | null;
  invoice: string | null;
  price_refs: string | null;
  fingerprint: string;
  checkout: string | null;
  verified: string | null;
  delivered: string | null;
  attempts: number;
  note: string | null;
  created: string;
  updated: string;
  totals: unknown;
  paddle_status: string | null;
  lease: string | null;
  due: string | null;
};
export class Fault extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function check(
  ok: unknown,
  code: string,
  message: string,
  status = 400,
): asserts ok {
  if (!ok) throw new Fault(code, message, status);
}
export function enabled() {
  return process.env.PADDLE_REMOTE_ENABLED === "true";
}
export function secure(r: Request) {
  check(enabled(), "disabled", "Unavailable.", 404);
  check(
    new URL(r.url).protocol === "https:" ||
      (process.env.NODE_ENV !== "production" &&
        new URL(r.url).hostname === "localhost"),
    "https",
    "HTTPS required.",
    403,
  );
}
export const now = () => Math.floor(Date.now() / 1000);
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const sign = (key: string, message: string | Buffer) =>
  createHmac("sha256", key).update(message).digest("hex");
export function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function key() {
  const k = Buffer.from(process.env.PADDLE_REMOTE_KEY || "", "base64");
  check(
    k.length === 32 && !k.equals(Buffer.alloc(32)),
    "config",
    "Configure the payment encryption key.",
    503,
  );
  return k;
}
export const tag = (purpose: string) => sign(key().toString("hex"), purpose);
export function seal(label: string, value: unknown) {
  const iv = randomBytes(12),
    c = createCipheriv("aes-256-gcm", key(), iv);
  c.setAAD(Buffer.from(label));
  const buf = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), buf]).toString("base64");
}
export function unseal<T>(label: string, s: string): T {
  const b = Buffer.from(s, "base64"),
    c = createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
  c.setAAD(Buffer.from(label));
  c.setAuthTag(b.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([c.update(b.subarray(28)), c.final()]).toString("utf8"),
  );
}
export function production() {
  return process.env.VERCEL_ENV === "production";
}
export function allowMode(mode: string) {
  check(
    production()
      ? mode === "live" && process.env.PADDLE_REMOTE_LIVE === "true"
      : mode === "sandbox",
    "config",
    "Live payments are locked.",
    503,
  );
}
export function liveCredentials(): Credentials {
  allowMode("live");
  const key = process.env.PADDLE_LIVE_API_KEY || "",
    token = process.env.PADDLE_LIVE_CLIENT_TOKEN || "",
    webhook = process.env.PADDLE_LIVE_WEBHOOK_SECRET || "";
  check(
    /^pdl_live_apikey_[!-~]{12,480}$/.test(key) &&
      /^live_[A-Za-z0-9_-]{10,250}$/.test(token) &&
      /^[!-~]{20,512}$/.test(webhook) &&
      webhook.startsWith("pdl_ntfset_") &&
      webhook !== token,
    "config",
    "Check the three Paddle Live secrets in Vercel Production.",
    503,
  );
  return { key, token, webhook };
}
export async function requireSale(
  mode: string,
  client: string,
  order: string,
  amount: number,
  currency: string,
) {
  allowMode(mode);
  if (mode !== "live") return;
  const [gate] = await sql`select g.singleton from ixp.live_gate g
    join ixp.settings s using(singleton)
    join ixp.clients c on c.id=${client}
    where s.mode='live' and s.tested_at is not null and c.active and c.connected is not null
      and ((not g.sales_open and g.pilot_until > now() and g.pilot_client=c.id
            and g.pilot_order=${order} and g.pilot_amount=${amount} and g.pilot_currency=${currency})
        or (g.sales_open and exists (
          select 1 from ixp.orders o where o.mode='live' and o.client=g.pilot_client
          and o.client_order=g.pilot_order and o.amount=g.pilot_amount and o.currency=g.pilot_currency
          and o.verified is not null and o.delivered is not null
          and exists (select 1 from ixp.events e where e.mode='live' and e.txn=o.txn and e.kind='transaction.completed')
        )))`;
  check(gate, "locked", "Checkout is temporarily unavailable.", 503);
}
export async function settings(): Promise<Settings> {
  const [r] = await sql`select * from ixp.settings`;
  allowMode(r.mode);
  if (r.mode === "live")
    return { ...liveCredentials(), mode: r.mode, revision: r.revision };
  check(
    r.credentials,
    "config",
    "Configure Paddle keys, webhook and HTTPS first.",
    503,
  );
  return {
    ...unseal<Credentials>("settings:" + r.mode, r.credentials),
    mode: r.mode,
    revision: r.revision,
  };
}
export async function limited(bucket: string, max: number) {
  const [r] =
    await sql`insert into ixp.limits values(${hash(bucket)},${Math.floor(now() / 60)},1)
 on conflict(minute,bucket) do update set hits=ixp.limits.hits+1 returning hits`;
  check(r.hits <= max, "rate", "Too many requests.", 429);
}
export async function bytes(r: Request, max: number) {
  const reader = r.body?.getReader(),
    parts: Uint8Array[] = [];
  let n = 0;
  while (reader) {
    const x = await reader.read();
    if (x.done) break;
    n += x.value.length;
    if (n > max) {
      await reader.cancel();
      throw max === 150000
        ? new Fault("auth", "Invalid client signature or timestamp.", 403)
        : new Fault("size", "Request too large.", 413);
    }
    parts.push(x.value);
  }
  return Buffer.concat(parts);
}
export function decode(b: Buffer) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b));
  } catch {
    return null;
  }
}
export function json(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}
export function error(e: unknown) {
  const f =
    e instanceof Fault
      ? e
      : new Fault("db", "Unable to process payment request.", 503);
  return json(
    { code: f.code, message: f.message, data: { status: f.status } },
    f.status,
  );
}
export function validUrl(url: string, origin: string) {
  try {
    if (
      typeof url !== "string" ||
      url.length > 4096 ||
      /[\s\\#\x00-\x1f\x7f]|%0[ad]/i.test(url)
    )
      return false;
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      u.origin === origin &&
      !u.username &&
      !u.password &&
      !u.port &&
      url.startsWith(origin + "/") &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}$/.test(u.hostname) &&
      !u.hostname.endsWith(".local")
    );
  } catch {
    return false;
  }
}
export const money = (v: number | string) =>
  String(v).padStart(3, "0").replace(/(..)$/, ".$1");
