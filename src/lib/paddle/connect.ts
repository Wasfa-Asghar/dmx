import { randomBytes } from "node:crypto";
import {
  allowMode,
  bytes,
  check,
  decode,
  hash,
  limited,
  seal,
  sql,
  tag,
  validUrl,
} from "./core";

// The merchant must choose the actual approved software category for InvoiceX.
export const softwareTaxes = ["standard", "saas"];
const randomHex = () => randomBytes(32).toString("hex");
const denied = "Invalid, expired or already used connection key.";
function originOf(input: unknown) {
  if (typeof input !== "string" || input.length > 260) return "";
  try {
    const u = new URL(input);
    if (input !== u.origin && input !== u.origin + "/") return "";
    if (
      !validUrl(u.origin + "/", u.origin) ||
      u.hostname
        .split(".")
        .some((l) => l.length > 63 || l.startsWith("-") || l.endsWith("-"))
    )
      return "";
    return u.origin;
  } catch {
    return "";
  }
}
function sitePath(value: unknown, origin: string): value is string {
  return (
    typeof value === "string" && (value === origin || validUrl(value, origin))
  );
}
export async function issueKey(f: URLSearchParams) {
  const origin = originOf(f.get("origin")?.trim()),
    category = f.get("category") || "";
  const descriptions = [
    ...new Set(
      (f.get("descriptions") || "")
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
  check(
    origin &&
      softwareTaxes.includes(category) &&
      f.get("approved") === "yes" &&
      descriptions.length &&
      descriptions.length <= 30 &&
      descriptions.every(
        (x) => Buffer.byteLength(x) <= 2000 && !/[<>\x00-\x1f\x7f]/.test(x),
      ),
    "approval",
    "Confirm the approved InvoiceX descriptions, software tax category and exact HTTPS store origin.",
  );
  const key = "prpc_connect_" + randomHex();
  const expires = await sql.begin(async (q) => {
    // Serialize issuance with other issuers, redemptions and legacy client edits.
    const [s] = await q`select mode,revision from ixp.settings for update`;
    allowMode(s.mode);
    check(
      String(s.revision) === f.get("config"),
      "config",
      "Reload the client list before issuing a key.",
      409,
    );
    const prior =
      await q`select 1 from ixp.clients where origin=${origin} limit 1`;
    check(
      !prior.length,
      "registered",
      "Store already registered. Manage the existing client instead.",
      409,
    );
    await q`update ixp.connection_keys set revoked_at=clock_timestamp()
      where origin=${origin} and revoked_at is null and consumed_at is null`;
    const [row] =
      await q`insert into ixp.connection_keys(key_hash,origin,mode,category,descriptions)
      values(${hash(key)},${origin},${s.mode},${category},${JSON.stringify(descriptions)}::jsonb) returning expires_at`;
    return new Date(row.expires_at).toISOString();
  });
  return { key, origin, expires };
}
export async function revokeKey(id: string) {
  check(/^[0-9a-f-]{36}$/.test(id), "key", "Invalid invitation.");
  const rows =
    await sql`update ixp.connection_keys set revoked_at=clock_timestamp()
    where id=${id} and revoked_at is null and consumed_at is null returning id`;
  check(rows.length, "key", "Key no longer pending.", 409);
}
export async function setActive(f: URLSearchParams) {
  const id = f.get("id") || "",
    active = f.get("active");
  check(
    /^[a-z0-9_-]{1,64}$/.test(id) && (active === "yes" || active === "no"),
    "client",
    "Invalid client.",
  );
  const rows =
    await sql`update ixp.clients set active=${active === "yes"},revision=revision+1,
    connected=null where id=${id} and revision::text=${f.get("revision") || ""} returning id`;
  check(rows.length, "client", "Client changed. Refresh the page.", 409);
}
export async function connect(r: Request) {
  check(new URL(r.url).protocol === "https:", "https", "HTTPS required.", 403);
  await limited("connect:ip:" + (r.headers.get("x-real-ip") || "unknown"), 30);
  const auth = /^Bearer (prpc_connect_[0-9a-f]{64})$/.exec(
    r.headers.get("authorization") || "",
  );
  check(auth, "key", denied, 403);
  check(
    /^application\/json(?:\s*;|$)/i.test(r.headers.get("content-type") || ""),
    "type",
    "Expected JSON.",
    415,
  );
  const d = decode(await bytes(r, 16384));
  check(
    d?.version === 1 &&
      typeof d.store_name === "string" &&
      d.store_name.trim() &&
      d.store_name.length <= 120 &&
      !/[<>\x00-\x1f\x7f]/.test(d.store_name),
    "payload",
    "Invalid registration version or store name.",
  );
  const origin = originOf(d.origin);
  check(
    origin &&
      d.origin === origin &&
      sitePath(d.site_url, origin) &&
      typeof d.callback_url === "string" &&
      validUrl(d.callback_url, origin),
    "origin",
    "Invalid HTTPS origin, website or callback.",
    403,
  );
  const digest = hash(auth[1]);
  const response = await sql.begin(async (q) => {
    const [s] = await q`select mode from ixp.settings for share`;
    allowMode(s.mode);
    const [approval] =
      await q`select id,category,descriptions from ixp.connection_keys
      where key_hash=${digest} and mode=${s.mode} and origin=${origin}
      and revoked_at is null and consumed_at is null and expires_at>clock_timestamp() for update`;
    check(approval, "key", denied, 403);
    const existing =
      await q`select 1 from ixp.clients where origin=${origin} limit 1`;
    check(!existing.length, "registered", "Store already registered.", 409);
    const client_id = "prpc_" + randomBytes(16).toString("hex"),
      shared_secret = randomHex();
    await q`insert into ixp.clients(id,name,origin,callback,category,descriptions,secret,secret_tag,active)
      values(${client_id},${d.store_name.trim()},${origin},${d.callback_url},${approval.category},
      ${JSON.stringify(approval.descriptions)}::jsonb,${seal("client:" + client_id, shared_secret)},${tag("shared:" + shared_secret)},true)`;
    const used =
      await q`update ixp.connection_keys set consumed_at=clock_timestamp(),client_id=${client_id},site_url=${d.site_url}
      where id=${approval.id} and consumed_at is null and revoked_at is null and expires_at>clock_timestamp() returning id`;
    check(used.length, "key", denied, 403);
    return {
      ok: true,
      version: 1,
      client_id,
      shared_secret,
      origin,
      callback_url: d.callback_url,
    };
  });
  return Response.json(response, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
