import { sql, tid, enabled, settings, type Order, type Client } from "./core";
import { destinations } from "./delivery";
export async function lookup(txn: string) {
  if (!enabled() || !tid.test(txn)) return null;
  const cfg = await settings();
  const [o] = await sql<
    Order[]
  >`select * from ixp.orders where txn=${txn} and mode=${cfg.mode}`;
  if (!o) return null;
  const [c] = await sql<
    Client[]
  >`select * from ixp.clients where id=${o.client} and active`;
  if (!c) return null;
  const urls = destinations(o, c);
  return { o, urls, cfg };
}
