import {
  sql,
  check,
  bytes,
  decode,
  seal,
  Fault,
  settings,
  secure,
  error,
  json,
  tid,
  limited,
  requireSale,
  type Settings,
  type Client,
  type Order,
} from "./core";
import { authenticate, confirmed, parseOrder, verifyWebhook } from "./protocol";
import {
  api,
  checkoutUrl,
  validate,
  payload,
  testConnection,
  type Transaction,
} from "./paddle";
async function create(
  c: Client,
  cfg: Settings,
  p: ReturnType<typeof parseOrder>,
) {
  const { amount, currency, items, urls, fingerprint, order_id } = p;
  await requireSale(cfg.mode, c.id, order_id, amount, currency);
  const { o, fresh } = await sql.begin(async (q) => {
    const [ready] =
      await q`select singleton from ixp.settings where revision=${cfg.revision} for share`;
    const [active] =
      await q`select id from ixp.clients where id=${c.id} and revision=${c.revision} and active for share`;
    check(
      ready && active,
      "config",
      "Settings changed. Retry with a fresh signature.",
      409,
    );
    const [old] = await q<
      Order[]
    >`select * from ixp.orders where client=${c.id} and client_order=${order_id}`;
    if (old) return { o: old, fresh: false };
    const [o] = await q<
      Order[]
    >`insert into ixp.orders(client,client_order,mode,fingerprint,amount,currency,items,urls)
 values(${c.id},${order_id},${cfg.mode},${fingerprint},${amount},${currency},${JSON.stringify(items)}::jsonb,${seal("urls:" + c.id + ":" + order_id, urls)})
 on conflict(client,client_order) do nothing returning *`;
    check(
      o,
      "concurrent",
      "Order creation already in progress or database error. Retry shortly.",
      409,
    );
    return { o, fresh: true };
  });
  if (!fresh) {
    check(
      o.fingerprint === fingerprint && o.mode === cfg.mode,
      "conflict",
      "Order changed or environment differs. Review the existing transaction before creating another.",
      409,
    );
    check(
      o.txn && o.checkout && ["pending", "failed"].includes(o.state),
      "state",
      "Existing payment requires review or is already complete.",
      409,
    );
    return {
      remote_order_id: o.id,
      transaction_id: o.txn,
      checkout_url: o.checkout,
    };
  }
  let txn: string | null = null;
  try {
    const t = await api<Transaction>(cfg, "/transactions", payload(o));
    if (tid.test(t.id)) txn = t.id;
    const url = checkoutUrl(t),
      refs = validate(o, t);
    check(
      ["draft", "ready"].includes(t.status),
      "checkout",
      "Unexpected initial status.",
      502,
    );
    const saved =
      await sql`update ixp.orders set txn=${t.id},checkout=${url},price_refs=${refs},state='pending',paddle_status=${t.status},due=now()+interval '60 seconds' where id=${o.id} and state='creating' returning id`;
    check(
      saved.length,
      "database",
      "Unable to bind transaction. Review server order.",
      502,
    );
    return { remote_order_id: o.id, transaction_id: t.id, checkout_url: url };
  } catch (e) {
    const f =
      e instanceof Fault
        ? e
        : new Fault(
            "database",
            "Transaction outcome uncertain. Review server order.",
            502,
          );
    await sql`update ixp.orders set state='review',note=${f.message},txn=case when not exists(select 1 from ixp.orders where txn=${txn}) then ${txn} else null end where id=${o.id} and state='creating'`;
    throw f;
  }
}
const kinds = [
  "transaction.completed",
  "transaction.payment_failed",
  "transaction.canceled",
  "adjustment.created",
  "adjustment.updated",
];
async function receive(r: Request, b: Buffer, cfg: Settings) {
  verifyWebhook(r.headers.get("paddle-signature") || "", b, cfg.webhook);
  const e = decode(b),
    kind = e?.event_type;
  if (!kinds.includes(kind)) return;
  const adj = kind.startsWith("adjustment."),
    d = e.data,
    id = adj ? d?.transaction_id : d?.id;
  check(
    tid.test(id) &&
      /^evt_[a-z0-9]{26}$/.test(e.event_id) &&
      Number.isFinite(Date.parse(e.occurred_at)),
    "payload",
    "Invalid event transaction.",
  );
  const field = (v: unknown) =>
    typeof v === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v) ? v : null;
  await sql.begin(async (q) => {
    const inserted =
      await q`insert into ixp.events(id,mode,txn,kind,occurred,adjustment,action,status,amount,currency)
 values(${e.event_id},${cfg.mode},${id},${kind},${new Date(e.occurred_at).toISOString()},${adj ? field(d.id) : null},${field(d.action)},${field(d.status)},${field(d.totals?.total)},${field(d.currency_code)})
 on conflict do nothing returning id`;
    if (!inserted.length) return;
    if (adj)
      await q`update ixp.orders set state='review',note='Adjustment received. Review refund or dispute in Paddle.',due=null where txn=${id} and mode=${cfg.mode}`;
    else
      await q`update ixp.orders set due=now() where txn=${id} and mode=${cfg.mode} and delivered is null and state not in ('review','creating')`;
  });
}
export async function handle(r: Request, op: string) {
  try {
    secure(r);
    check(
      ["health", "order", "webhook", "confirm"].includes(op),
      "rest_no_route",
      "Unknown route.",
      404,
    );
    const hook = op === "webhook";
    await limited(
      (hook ? "hook:" : "ip:") + (r.headers.get("x-real-ip") || "unknown"),
      hook ? 1800 : 300,
    );
    const raw = await bytes(r, hook ? 1000000 : 150000);
    if (hook) {
      await receive(r, raw, await settings());
      return json({ ok: true });
    }
    const { c, d } = await authenticate(r, op, raw),
      cfg = await settings();
    if (op === "confirm") return json(await confirmed(c, d, cfg.mode));
    if (op === "health") {
      if (c.secret === "shared-pending")
        return json({
          ok: true,
          mode: cfg.mode,
          approval: "pending",
          payments_available: false,
        });
      if (
        c.secret === "shared-v2" ||
        (c.secret === "shared-v1" && d.installation)
      ) {
        if (!c.connected) {
          await testConnection(cfg);
          const updated =
            await sql`update ixp.clients set connected=now() where id=${c.id} and active and revision=${c.revision} returning id`;
          check(updated.length, "state", "Store changed.", 409);
        }
        const available =
          cfg.mode === "sandbox" ||
          (
            await sql`select 1 from ixp.live_gate g join ixp.settings s using(singleton)
          where s.tested_at is not null and (g.sales_open or (g.pilot_until>now() and g.pilot_client=${c.id}))`
          ).length > 0;
        return json({
          ok: true,
          mode: cfg.mode,
          approval: "approved",
          payments_available: available,
        });
      }
      await testConnection(cfg);
      await sql`update ixp.clients set connected=now() where id=${c.id} and revision=${c.revision}`;
      return json({ ok: true, mode: cfg.mode });
    }
    return json(await create(c, cfg, parseOrder(d, c)));
  } catch (e) {
    return error(e);
  }
}
