import { randomUUID } from "node:crypto";
import {
  check,
  Fault,
  sql,
  settings,
  tid,
  now,
  type Client,
  type Order,
  type Settings,
} from "./core";
import { api, validate, checkoutUrl, type Transaction } from "./paddle";
import { send } from "./delivery";

async function claim(mode: string, id?: number) {
  const [o] = await sql<
    Order[]
  >`update ixp.orders set lease=${randomUUID()},lease_until=now()+interval '90 seconds'
 where id=(select id from ixp.orders where mode=${mode} and (lease_until is null or lease_until<now())
 and ${id ? sql`id=${id} and state<>'creating'` : sql`due<=now() and state not in ('creating','review') and delivered is null`}
 order by due limit 1 for update skip locked) returning *`;
  return o;
}
async function reconcile(
  o: Order,
  cfg: Settings,
  candidate?: string,
  deliver = send,
) {
  const txn = o.txn || candidate;
  try {
    check(
      txn && tid.test(txn),
      "state",
      "Supply the matching Paddle transaction ID.",
      409,
    );
    const t = await api<Transaction>(cfg, "/transactions/" + txn);
    check(t.id === txn, "mismatch", "Paddle transaction ID mismatch.", 502);
    const refs = validate(o, t);
    const url =
      o.checkout ||
      (["draft", "ready"].includes(t.status) ? checkoutUrl(t) : null);
    const attempt = await sql.begin(async (q) => {
      const [locked] = await q<
        Order[]
      >`select * from ixp.orders where id=${o.id} and lease=${o.lease} for update`;
      if (!locked) return;
      const events =
        await q`select kind from ixp.events where txn=${txn} and mode=${cfg.mode} order by occurred desc`;
      // A refund or dispute is an independent, persistent fulfillment hold.
      const hold = events.some((e) => e.kind.startsWith("adjustment."));
      const confirmed = events.some((e) => e.kind === "transaction.completed");
      const paid = t.status === "completed" && confirmed;
      const failed =
        events[0]?.kind === "transaction.payment_failed" ||
        t.payments?.[0]?.status === "error";
      let state = paid
        ? "completed"
        : t.status === "canceled"
          ? "canceled"
          : ["paid", "completed"].includes(t.status)
            ? "processing"
            : failed
              ? "failed"
              : "pending";
      let note =
        state === "processing"
          ? "Awaiting completed transaction and signed event."
          : "Paddle status: " + t.status;
      if (hold || (locked.verified && !paid)) {
        state = "review";
        note = hold
          ? "Adjustment on file. Review in Paddle."
          : "Previously verified payment changed.";
      }
      const notify = state === "completed" && !locked.delivered;
      const due = ["canceled", "review", "completed"].includes(state)
        ? null
        : new Date((now() + (state === "processing" ? 60 : 300)) * 1000);
      await q`update ixp.orders set txn=${txn},checkout=${url},price_refs=${refs},invoice=coalesce(${t.invoice_number || null},invoice),
 totals=${JSON.stringify(t.details.totals)}::jsonb,paddle_status=${t.status},state=${state},note=${note},
 verified=case when ${paid && !hold} then coalesce(verified,now()) else verified end,
 due=case when ${notify} then now()+interval '2 minutes' else ${due?.toISOString() ?? null}::timestamptz end,
 lease=case when ${notify} then lease else null end,lease_until=case when ${notify} then lease_until else null end where id=${o.id}`;
      if (!notify) return;
      const n = locked.attempts + 1;
      await q`update ixp.orders set attempts=${n} where id=${o.id}`;
      await q`insert into ixp.attempts(order_id,n) values(${o.id},${n})`;
      return n;
    });
    if (!attempt) return;
    const [c] = await sql<
      Client[]
    >`select c.* from ixp.clients c join ixp.orders o on o.client=c.id where o.id=${o.id} and o.state='completed' and o.lease=${o.lease} and c.active`;
    const result = c
      ? await deliver({ ...o, txn }, c)
      : "Store inactive or review pending";
    const ok = result === "Delivered";
    const next = new Date(
      (now() + Math.min(21600, 60 * 2 ** Math.min(attempt - 1, 9))) * 1000,
    );
    await sql.begin(async (q) => {
      await q`update ixp.attempts set result=${result} where order_id=${o.id} and n=${attempt}`;
      await q`update ixp.orders set delivered=case when ${ok} then now() else delivered end,
 due=case when state='review' or ${ok} then null else ${next.toISOString()}::timestamptz end,
 lease=null,lease_until=null,note=case when state='review' then note else ${result} end where id=${o.id} and lease=${o.lease}`;
    });
  } catch (e) {
    const review = !(
      e instanceof Fault && ["transport", "api"].includes(e.code)
    );
    const note =
      e instanceof Fault
        ? e.message
        : "Verification error. Inspect the Paddle transaction.";
    await sql`update ixp.orders set state=case when ${review} then 'review' else state end,note=${note},
 due=case when ${review} or state='review' or delivered is not null then null else now()+interval '5 minutes' end,
 lease=null,lease_until=null where id=${o.id} and lease=${o.lease}`;
    if (candidate !== undefined || !o.txn) throw new Fault("state", note, 409);
  }
}
export async function manual(id: number, retry: boolean, candidate: string) {
  const cfg = await settings();
  check(Number.isSafeInteger(id) && id > 0, "order", "Invalid order.");
  const o = await claim(cfg.mode, id);
  check(o, "state", "Order busy, missing or in another environment.", 409);
  if (retry && (o.state !== "completed" || o.delivered || !o.verified)) {
    await sql`update ixp.orders set lease=null,lease_until=null where id=${id} and lease=${o.lease}`;
    throw new Fault("state", "No pending verified callback.", 409);
  }
  await reconcile(o, cfg, candidate);
}
export async function run(deliver = send) {
  const cfg = await settings();
  await sql`delete from ixp.nonces where expires<now()`;
  await sql`delete from ixp.limits where minute<${Math.floor(now() / 60) - 2}`;
  await sql`update ixp.orders set state='review',note='Creation interrupted. Check Paddle before recovery.' where state='creating' and created<now()-interval '3 minutes'`;
  let count = 0;
  const deadline = Date.now() + 23000;
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (Date.now() < deadline && count < 24) {
        const o = await claim(cfg.mode);
        if (!o) break;
        count++;
        await reconcile(o, cfg, undefined, deliver);
      }
    }),
  );
  return count;
}
