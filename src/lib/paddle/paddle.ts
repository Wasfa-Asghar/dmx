import {
  pay,
  tid,
  Fault,
  check,
  hash,
  type Settings,
  type Order,
} from "./core";
type Totals = {
  currency_code: string;
  discount: string;
  credit: string;
  grand_total: string;
  total: string;
  tax: string;
  subtotal: string;
  balance: string;
};
export type Transaction = {
  id: string;
  status: string;
  invoice_number?: string;
  currency_code: string;
  collection_mode: string;
  checkout?: { url: string };
  custom_data: { remote_order_id: string; invoice_reference: string };
  discount_id?: string | null;
  items: Array<{
    quantity: number;
    price: {
      id: string;
      product_id: string;
      billing_cycle: null;
      tax_mode: string;
      unit_price: { amount: string; currency_code: string };
    };
  }>;
  details: {
    totals: Totals;
    line_items: Array<{
      quantity: number;
      price_id: string;
      product: {
        name: string;
        description: string;
        id: string;
        tax_category: string;
      };
      totals: { total: string; discount: string };
    }>;
  };
  payments?: Array<{ status: string; created_at: string }>;
};
export async function api<T>(
  cfg: Settings,
  path: string,
  body?: unknown,
): Promise<T> {
  try {
    const base =
      cfg.mode === "live"
        ? "https://api.paddle.com"
        : "https://sandbox-api.paddle.com";
    const r = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + cfg.key,
        "Paddle-Version": "1",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok)
      throw new Fault("api", "Paddle API returned HTTP " + r.status + ".", 502);
    const { data } = await r.json();
    check(data, "api", "Invalid Paddle API response.", 502);
    return data;
  } catch (e) {
    if (e instanceof Fault) throw e;
    throw new Fault(
      "transport",
      "Paddle request outcome uncertain. Review remote order and Paddle dashboard.",
      502,
    );
  }
}
export async function testConnection(cfg: Settings) {
  const d = await api<{ default_url: string }>(cfg, "/settings/checkout-url");
  check(
    d.default_url?.replace(/\/$/, "") === pay.slice(0, -1),
    "default_link",
    "Set the exact default payment link displayed in server settings.",
    503,
  );
}
export function payload(o: Order) {
  return {
    items: o.items,
    currency_code: o.currency,
    collection_mode: "automatic",
    custom_data: {
      remote_order_id: String(o.id),
      invoice_reference: "InvoiceX-" + o.id,
    },
  };
}
export function checkoutUrl(t: Transaction) {
  const url = t.checkout?.url;
  check(
    tid.test(t.id) &&
      url &&
      (url === pay + "?_ptxn=" + t.id ||
        url === pay.slice(0, -1) + "?_ptxn=" + t.id),
    "checkout",
    "Unexpected Paddle checkout response. Review server order.",
    502,
  );
  return url;
}
// Match entire multisets, including products from details.line_items and immutable price IDs.
export function validate(o: Order, t: Transaction) {
  const c = t.custom_data,
    a = t.details?.totals;
  const mismatch =
    "Paddle reference, currency, product or total mismatch. Review before fulfillment.";
  function match(ok: unknown): asserts ok {
    check(ok, "mismatch", mismatch, 502);
  }
  match(
    tid.test(t.id) &&
      (!o.txn || o.txn === t.id) &&
      c?.remote_order_id === String(o.id) &&
      c.invoice_reference === "InvoiceX-" + o.id &&
      Object.keys(c).length === 2,
  );
  match(
    t.collection_mode === "automatic" &&
      !t.discount_id &&
      t.currency_code === o.currency &&
      a?.currency_code === o.currency &&
      a.grand_total === String(o.amount) &&
      a.total === a.grand_total &&
      a.discount === "0" &&
      a.credit === "0",
  );
  match(
    /^\d+$/.test(a.subtotal) &&
      /^\d+$/.test(a.tax) &&
      Number(a.subtotal) + Number(a.tax) === o.amount,
  );
  if (t.status === "completed") match(a.balance === "0");
  const lines = t.details.line_items;
  match(
    Array.isArray(t.items) &&
      Array.isArray(lines) &&
      t.items.length === o.items.length &&
      lines.length === o.items.length,
  );
  const expected = o.items
    .map(({ price: p, quantity: q }) =>
      JSON.stringify([
        q,
        p.unit_price.amount,
        p.product.description,
        p.product.tax_category,
      ]),
    )
    .sort();
  const ids: string[] = [];
  const actual = t.items
    .map(({ quantity: q, price: p }) => {
      const l = lines.find((x) => x.price_id === p.id);
      match(
        /^pri_[a-z0-9]{26}$/.test(p.id) &&
          p.billing_cycle === null &&
          p.tax_mode === "internal" &&
          p.unit_price.currency_code === o.currency &&
          l?.quantity === q &&
          l.product?.id === p.product_id &&
          l.product.name === "InvoiceX",
      );
      match(
        l.totals.discount === "0" &&
          l.totals.total === String(q * Number(p.unit_price.amount)),
      );
      ids.push([p.id, p.product_id, q].join(":"));
      return JSON.stringify([
        q,
        p.unit_price.amount,
        l.product.description,
        l.product.tax_category,
      ]);
    })
    .sort();
  match(
    JSON.stringify(actual) === JSON.stringify(expected) &&
      new Set(t.items.map((x) => x.price.id)).size === actual.length,
  );
  const refs = hash(ids.sort().join("|"));
  match(!o.price_refs || o.price_refs === refs);
  return refs;
}
