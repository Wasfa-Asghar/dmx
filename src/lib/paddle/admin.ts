import {
  allowMode,
  check,
  seal,
  sql,
  tag,
  unseal,
  validUrl,
  type Credentials,
  type Client,
} from "./core";
export function csrf(session: string) {
  return tag("admin:" + session);
}
export async function saveConfig(f: URLSearchParams) {
  const mode = f.get("mode") || "";
  allowMode(mode);
  check(
    mode === "sandbox",
    "config",
    "Live credentials are managed in Vercel Production.",
    403,
  );
  await sql.begin(async (q) => {
    const [old] = await q`select * from ixp.settings for update`;
    check(
      old.revision === Number(f.get("revision")),
      "config",
      "Reload settings before editing.",
      409,
    );
    if (old.mode !== mode) {
      const [busy] =
        await q`select id from ixp.orders where delivered is null and state<>'canceled' limit 1`;
      check(
        !busy,
        "state",
        "Settle open orders before switching environments.",
        409,
      );
    }
    const prior =
      old.credentials && old.mode === mode
        ? unseal<Credentials>("settings:" + mode, old.credentials)
        : null;
    const pick = (k: keyof Credentials) => f.get(k)?.trim() || prior?.[k] || "";
    const key = pick("key"),
      token = pick("token"),
      webhook = pick("webhook");
    check(
      /^[!-~]{20,512}$/.test(key) &&
        /^[!-~]{20,512}$/.test(webhook) &&
        /^(test|live)_[A-Za-z0-9_-]{10,250}$/.test(token) &&
        token.startsWith("test_") &&
        key !== token &&
        webhook !== token &&
        key !== webhook,
      "config",
      "Enter all three distinct credentials for this environment.",
    );
    if (key.startsWith("pdl_"))
      check(
        key.startsWith("pdl_sdbx_"),
        "config",
        "API key environment differs.",
      );
    await q`update ixp.settings set credentials=${seal("settings:" + mode, { key, token, webhook })},mode=${mode},revision=revision+1,tested_at=null`;
    if (old.mode !== mode)
      await q`update ixp.clients set connected=null,active=false,revision=revision+1`;
  });
}
export async function saveClient(f: URLSearchParams) {
  const get = (k: string) => f.get(k)?.trim() || "";
  const id = get("id"),
    origin = get("origin"),
    callback = get("callback"),
    category = get("category"),
    name = get("name"),
    secret = get("secret");
  const descriptions = [
    ...new Set(
      get("descriptions")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  check(
    get("approved") === "yes" &&
      /^[a-z0-9_-]{1,64}$/.test(id) &&
      name &&
      name.length <= 120 &&
      /^[a-z_]{2,50}$/.test(category) &&
      validUrl(callback, origin) &&
      descriptions.length &&
      descriptions.length <= 30 &&
      descriptions.every(
        (s) => Buffer.byteLength(s) <= 2000 && !/[<>\x00-\x1f]/.test(s),
      ),
    "client",
    "Check authorization, description, HTTPS origin, callback and tax category.",
  );
  await sql.begin(async (q) => {
    const [current] = await q`select revision from ixp.settings for update`;
    check(
      current.revision === Number(f.get("config")),
      "config",
      "Reload clients after a settings change.",
      409,
    );
    const [old] = await q<
      Client[]
    >`select * from ixp.clients where id=${id} for update`;
    check(
      (old?.revision || 0) === Number(get("revision")),
      "client",
      "Client exists or was changed. Reload clients.",
      409,
    );
    check(
      (old && !secret) || /^[!-~]{32,256}$/.test(secret),
      "client",
      "Use a unique random secret of at least 32 characters.",
    );
    if (old) {
      check(
        old.origin === origin,
        "client",
        "Use a new ID when changing the origin.",
      );
      if (old.callback !== callback) {
        const [busy] =
          await q`select id from ixp.orders where client=${id} and delivered is null and state<>'canceled' limit 1`;
        check(!busy, "client", "Settle open orders before changing callback.");
      }
    }
    const actual = secret || unseal<string>("client:" + id, old.secret);
    await q`insert into ixp.clients(id,name,origin,callback,category,descriptions,secret,secret_tag,active)
 values(${id},${name},${origin},${callback},${category},${JSON.stringify(descriptions)}::jsonb,${seal("client:" + id, actual)},${tag("shared:" + actual)},${get("active") === "yes"})
 on conflict(id) do update set name=excluded.name,callback=excluded.callback,category=excluded.category,descriptions=excluded.descriptions,
 secret=excluded.secret,secret_tag=excluded.secret_tag,active=excluded.active,connected=null,revision=ixp.clients.revision+1`;
  });
}
