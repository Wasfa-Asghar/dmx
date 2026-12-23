import { softwareTaxes } from "@/lib/paddle/connect";
import Link from "next/link";
import { redirect, notFound } from "next/navigation";
import { getAdminSession } from "@/lib/admin-auth";
import {
  enabled,
  production,
  liveCredentials,
  money,
  pay,
  webhook,
  sql,
  tag,
  type Client,
  type Order,
} from "@/lib/paddle/core";
import { csrf } from "@/lib/paddle/admin";
import { currencies } from "@/lib/paddle/protocol";
import type { ReactNode } from "react";

export const metadata = {
  title: "Paddle Remote Payments | InvoiceX",
  robots: { index: false, follow: false },
};
const panel = "rounded-2xl border border-slate-200 bg-white p-5 shadow-sm";
const path = "/admin/paddle";
type Query = Record<string, string | undefined>;
const when = (v?: Date | string | null) =>
  v ? new Date(v).toISOString().slice(0, 19).replace("T", " ") : "—";
const cb = (o: Order) =>
  o.delivered
    ? "Delivered"
    : o.state === "review"
      ? "On hold"
      : o.verified
        ? "Retry pending"
        : "Awaiting verification";
function Form({
  token,
  action,
  children,
  id,
}: {
  token: string;
  action: string;
  children: ReactNode;
  id?: number;
}) {
  return (
    <form method="post" action="/api/paddle/admin" className="grid gap-4">
      <input type="hidden" name="csrf" value={token} />
      <input type="hidden" name="action" value={action} />
      {id && <input type="hidden" name="id" value={id} />}
      {children}
    </form>
  );
}
function Table({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full whitespace-nowrap text-left text-sm">
        <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
          <tr>
            {headers.map((h) => (
              <th key={h} className="p-3">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-slate-100">
              {r.map((v, j) => (
                <td key={j} className="p-3">
                  {v ?? "—"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && (
        <p className="p-4 text-center text-slate-500">No records found.</p>
      )}
    </div>
  );
}
async function Orders({ q, mode }: { q: Query; mode: string }) {
  const [counts] =
    await sql`select count(*) as total,count(*) filter(where state='completed') as completed,
 count(*) filter(where state in ('pending','processing','creating')) as pending,
 count(*) filter(where state='failed') as failed,count(*) filter(where state='review') as review,
 count(*) filter(where state='canceled') as canceled from ixp.orders where mode=${mode}`;
  const volume =
    await sql`select currency,sum(amount)::text as total from ixp.orders where mode=${mode} and verified is not null group by currency order by currency`;
  const clients = await sql`select id,name from ixp.clients order by name`;
  const page = /^[1-9]\d{0,5}$/.test(q.page || "") ? Number(q.page) : 1;
  const search = "%" + (q.q || "").slice(0, 96) + "%";
  const date =
    q.date &&
    /^\d{4}-\d\d-\d\d$/.test(q.date) &&
    Number.isFinite(Date.parse(q.date))
      ? new Date(q.date)
      : null;
  const rows = await sql<
    (Order & { origin: string })[]
  >`select o.*,c.origin from ixp.orders o join ixp.clients c on c.id=o.client
 where o.mode=${mode}
 ${q.q ? sql`and concat_ws(' ',o.id,o.client_order,o.txn,c.name,c.origin,o.invoice) ilike ${search}` : sql``}
 ${q.client ? sql`and o.client=${q.client}` : sql``}
 ${q.currency ? sql`and o.currency=${q.currency}` : sql``}
 ${q.status ? sql`and o.state=${q.status}` : sql``}
 ${date ? sql`and o.created>=${date.toISOString()} and o.created<${new Date(+date + 86400000).toISOString()}` : sql``}
 order by o.id desc limit 26 offset ${(page - 1) * 25}`;
  const pageURL = (n: number) =>
    path +
    "?" +
    new URLSearchParams({
      q: q.q || "",
      client: q.client || "",
      currency: q.currency || "",
      date: q.date || "",
      status: q.status || "",
      page: String(n),
    });
  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        {Object.entries(counts).map(([k, v]) => (
          <div key={k} className={panel}>
            <p className="capitalize text-slate-500">{k}</p>
            <strong className="text-2xl">{String(v)}</strong>
          </div>
        ))}
      </div>
      <section className={panel}>
        <h2>Verified volume · before adjustments</h2>
        <div className="flex flex-wrap gap-6">
          {volume.map((v) => (
            <strong key={v.currency}>
              {v.currency} {money(v.total)}
            </strong>
          ))}
          {!volume.length && "No verified payments yet."}
        </div>
      </section>
      <section className={panel}>
        <h2>Remote orders</h2>
        <form className="mb-5 flex flex-wrap items-end gap-3">
          <label>
            Search
            <input
              name="q"
              defaultValue={q.q}
              placeholder="Order, store or transaction"
            />
          </label>
          <label>
            Store
            <select name="client" defaultValue={q.client}>
              <option value="">All stores</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Currency
            <select name="currency" defaultValue={q.currency}>
              <option value="">All</option>
              {currencies.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label>
            Status
            <select name="status" defaultValue={q.status}>
              <option value="">All</option>
              {[
                "pending",
                "creating",
                "failed",
                "completed",
                "processing",
                "review",
                "canceled",
              ].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label>
            Created (UTC)
            <input name="date" type="date" defaultValue={q.date} />
          </label>
          <button>Filter</button>
          <Link href={path}>Clear</Link>
        </form>
        <Table
          headers={[
            "Order",
            "Website",
            "Client order",
            "Product",
            "Amount",
            "Paddle transaction",
            "Status",
            "Callback",
            "Created",
            "Updated",
          ]}
          rows={rows.slice(0, 25).map((o) => [
            <Link key={o.id} href={path + "?id=" + o.id}>
              #{o.id}
            </Link>,
            o.origin,
            o.client_order,
            "InvoiceX",
            o.currency + " " + money(o.amount),
            o.txn,
            o.state,
            cb(o),
            when(o.created),
            when(o.updated),
          ])}
        />
        <div className="mt-4 flex gap-5">
          {page > 1 && <Link href={pageURL(page - 1)}>Previous</Link>}Page{" "}
          {page}
          {rows.length > 25 && <Link href={pageURL(page + 1)}>Next</Link>}
        </div>
      </section>
    </>
  );
}
async function Detail({
  id,
  token,
  mode,
}: {
  id: number;
  token: string;
  mode: string;
}) {
  const [o] = await sql<
    Order[]
  >`select * from ixp.orders where id=${id} and mode=${mode}`;
  if (!o) notFound();
  const history =
    await sql`select * from ixp.history where order_id=${id} order by id desc`;
  const events =
    await sql`select * from ixp.events where txn=${o.txn} and mode=${mode} order by occurred desc`;
  const attempts =
    await sql`select * from ixp.attempts where order_id=${id} order by n desc`;
  return (
    <>
      <section className={panel}>
        <h2>
          InvoiceX-{id} · {o.currency} {money(o.amount)}
        </h2>
        <div className="grid gap-2 sm:grid-cols-2">
          <p>
            Store {o.client} · Client order #{o.client_order}
          </p>
          <p>Invoice {o.invoice || "awaiting issue"}</p>
          <p>
            Payment {o.state} · Callback {cb(o)}
          </p>
          <p>Last Paddle status {o.paddle_status || "unknown"}</p>
          <p>
            Verified {when(o.verified)} · Delivered {when(o.delivered)}
          </p>
          <p>Next check {when(o.due)}</p>
          {o.txn && (
            <a
              href={
                "https://" +
                (mode === "sandbox" ? "sandbox-" : "") +
                "vendors.paddle.com/transactions/" +
                o.txn
              }
              target="_blank"
              rel="noreferrer"
            >
              {o.txn} ↗
            </a>
          )}
        </div>
        <p className="my-4 rounded-lg bg-slate-50 p-3">
          {o.note || "Awaiting status"}
        </p>
        <details>
          <summary className="cursor-pointer">
            Products and transaction totals in minor units
          </summary>
          <pre className="overflow-auto p-3">
            {JSON.stringify({ items: o.items, totals: o.totals }, null, 2)}
          </pre>
        </details>
        <div className="mt-5 flex flex-wrap gap-4">
          <Form action="verify" token={token} id={id}>
            {!o.txn && (
              <label>
                Recover matching transaction
                <input required name="txn" placeholder="txn_…" />
              </label>
            )}
            <button>Verify transaction status</button>
          </Form>
          {o.verified && !o.delivered && o.state === "completed" && (
            <Form action="retry" token={token} id={id}>
              <button>Retry callback</button>
            </Form>
          )}
        </div>
      </section>
      <section className={panel}>
        <h2>Payment history</h2>
        <Table
          headers={["Time", "Status", "Details"]}
          rows={history.map((h) => [when(h.at), h.state, h.note])}
        />
      </section>
      <section className={panel}>
        <h2>Webhook history</h2>
        <Table
          headers={["Occurred", "Received", "Event", "Type", "Status"]}
          rows={events.map((e) => [
            when(e.occurred),
            when(e.received),
            e.id,
            e.kind,
            e.status,
          ])}
        />
      </section>
      <section className={panel}>
        <h2>Refunds and disputes</h2>
        <Table
          headers={["Time", "Adjustment", "Action", "Status", "Minor units"]}
          rows={events
            .filter((e) => e.adjustment)
            .map((e) => [
              when(e.occurred),
              e.adjustment,
              e.action,
              e.status,
              [e.currency, e.amount].join(" "),
            ])}
        />
      </section>
      <section className={panel}>
        <h2>Callback attempts</h2>
        <Table
          headers={["Attempt", "Time", "Result"]}
          rows={attempts.map((a) => [a.n, when(a.started), a.result])}
        />
      </section>
    </>
  );
}
async function Clients({
  token,
  revision,
}: {
  token: string;
  revision: number;
}) {
  const list = await sql<
    (Client & { site_url: string | null; registered: string | null })[]
  >`select c.id,c.name,c.origin,c.callback,c.category,c.descriptions,c.active,c.revision,c.connected,
    k.site_url,k.consumed_at as registered from ixp.clients c
    left join ixp.connection_keys k on k.client_id=c.id order by c.name`;
  const pending =
    await sql`select id,origin,expires_at,category from ixp.connection_keys
    where revoked_at is null and consumed_at is null and expires_at>now() order by expires_at`;
  function edit(c: Client) {
    return (
      <Form action="client" token={token}>
        <input type="hidden" name="config" value={revision} />
        <input type="hidden" name="revision" value={c.revision} />
        <div className="grid gap-4 sm:grid-cols-2">
          <label>
            Client name
            <input name="name" required defaultValue={c?.name} />
          </label>
          <label>
            Client ID
            <input name="id" readOnly required defaultValue={c?.id} />
          </label>
          <label>
            HTTPS origin
            <input
              type="url"
              required
              readOnly
              name="origin"
              defaultValue={c?.origin}
              placeholder="https://shop.example.com"
            />
          </label>
          <label>
            Exact callback URL
            <input
              type="url"
              name="callback"
              required
              defaultValue={c?.callback}
            />
          </label>
          <label>
            Approved tax category
            <input name="category" required defaultValue={c?.category} />
          </label>
          <label>
            Rotate shared secret (optional)
            <input
              name="secret"

              type="password"
              autoComplete="new-password"
              minLength={32}
              placeholder="Blank keeps current secret"
            />
          </label>
        </div>
        <label>
          Approved InvoiceX descriptions, one exact description per line
          <textarea
            required
            rows={3}
            defaultValue={c?.descriptions.join("\n")}
            name="descriptions"
          />
        </label>
        <label>
          <input type="checkbox" required name="approved" value="yes" /> I
          confirm Paddle authorizes this store, these InvoiceX purchases and the
          tax category.
        </label>
        <label>
          <input
            type="checkbox"
            name="active"
            value="yes"
            defaultChecked={c?.active}
          />{" "}
          Active
        </label>
        <button>Save client</button>
      </Form>
    );
  }
  return (
    <>
      <section className={panel}>
        <h2>Authorize a website</h2>
        <p className="mb-5 text-slate-600">
          Approve the website and InvoiceX product first. The store enters only
          the Payment Server URL and Secure Connection Key.
        </p>
        <Form token={token} action="issue">
          <input type="hidden" name="config" value={revision} />
          <div className="grid gap-4 sm:grid-cols-2">
            <label>
              Authorized HTTPS origin
              <input
                required
                type="url"
                name="origin"
                placeholder="https://shop.example.com"
                maxLength={260}
              />
            </label>
            <label>
              Approved Paddle tax category
              <select name="category" required defaultValue="">
                <option value="" disabled>
                  Choose approved category
                </option>
                {softwareTaxes.map((x) => (
                  <option value={x} key={x}>
                    {x}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Approved InvoiceX descriptions, one exact description per line
            <textarea name="descriptions" required rows={3} />
          </label>
          <label>
            <input name="approved" type="checkbox" required value="yes" /> I
            confirm Paddle authorizes this website, these InvoiceX purchases and
            the selected tax category.
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <button>Generate Secure Connection Key</button>
            <span className="text-slate-600">
              Single use · 15 minutes · Replaces any pending key for this
              website
            </span>
          </div>
        </Form>
      </section>
      {!!pending.length && (
        <section className={panel}>
          <h2>Pending connections</h2>
          {pending.map((k) => (
            <div
              key={k.id}
              className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 py-3"
            >
              <div>
                <strong className="break-all">{k.origin}</strong>
                <p>
                  {k.category} · Expires {when(k.expires_at)} UTC
                </p>
              </div>
              <Form token={token} action="revoke">
                <input type="hidden" name="invite" value={k.id} />
                <button>Revoke key</button>
              </Form>
            </div>
          ))}
        </section>
      )}
      <section className={panel}>
        <div className="flex justify-between gap-2">
          <h2>Authorized clients</h2>
          <a href={path + "?tab=clients"}>Refresh list</a>
        </div>
        {!list.length && (
          <p>Connected stores will appear here after they redeem a key.</p>
        )}
        {list.map((c) => (
          <article key={c.id} className="border-t border-slate-200 py-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <strong className="text-base">{c.name}</strong>
                <p className="break-all">{c.site_url || c.origin}</p>
              </div>
              <span
                className={
                  "rounded-full px-3 py-1 " +
                  (!c.active
                    ? "bg-slate-100"
                    : c.connected
                      ? "bg-teal-50 text-teal-900"
                      : "bg-amber-50 text-amber-900")
                }
              >
                {!c.active
                  ? "Disabled"
                  : c.connected
                    ? "Connected"
                    : "Awaiting health check"}
              </span>
            </div>
            <dl className="my-4 grid gap-3 break-all sm:grid-cols-2">
              <div>
                <dt>Client ID</dt>
                <dd className="font-mono">{c.id}</dd>
              </div>
              <div>
                <dt>Callback URL</dt>
                <dd>{c.callback}</dd>
              </div>
              <div>
                <dt>Registration date</dt>
                <dd>
                  {c.registered
                    ? when(c.registered)
                    : "Existing client · Date unavailable"}
                </dd>
              </div>
              <div>
                <dt>Last successful health check</dt>
                <dd>{when(c.connected)}</dd>
              </div>
              <div>
                <dt>Approved product</dt>
                <dd>InvoiceX · {c.category}</dd>
              </div>
            </dl>
            <div className="flex flex-wrap items-center gap-5">
              <Form token={token} action="toggle">
                <input type="hidden" name="id" value={c.id} />
                <input type="hidden" name="revision" value={c.revision} />
                <input
                  type="hidden"
                  name="active"
                  value={c.active ? "no" : "yes"}
                />
                <button>{c.active ? "Disable client" : "Enable client"}</button>
              </Form>
              <Link href={path + "?client=" + c.id}>View orders</Link>
            </div>
            <details className="mt-4">
              <summary className="mb-4 cursor-pointer">Edit client</summary>
              {edit(c)}
            </details>
          </article>
        ))}
      </section>
    </>
  );
}
export default async function Dashboard({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  if (!enabled()) notFound();
  const s = await getAdminSession();
  if (!s) redirect("/admin/login");
  if (s.role !== "superadmin") notFound();
  const token = csrf(s.sessionId),
    params = await searchParams;
  const q = Object.fromEntries(
    Object.entries(params).filter(([, v]) => typeof v === "string"),
  ) as Query;
  const [cfg] =
    await sql`select mode,revision,credentials is not null as configured,tested_at from ixp.settings`;
  const live = production();
  let configured = cfg.configured;
  if (live) {
    try {
      configured = cfg.mode === "live" && Boolean(liveCredentials());
    } catch {
      configured = false;
    }
  }
  return (
    <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 text-sm text-slate-800 [&_a]:font-medium [&_a]:text-teal-800 [&_a]:underline [&_button]:cursor-pointer [&_button]:rounded-lg [&_button]:bg-teal-800 [&_button]:px-4 [&_button]:py-2 [&_button]:font-medium [&_button]:text-white [&_h2]:mb-4 [&_h2]:text-lg [&_h2]:font-semibold [&_input:not([type=checkbox])]:block [&_input:not([type=checkbox])]:w-full [&_input]:rounded-md [&_input]:border [&_input]:border-slate-300 [&_input]:p-2 [&_select]:block [&_select]:rounded-md [&_select]:border [&_select]:border-slate-300 [&_select]:p-2 [&_textarea]:block [&_textarea]:w-full [&_textarea]:rounded-lg [&_textarea]:border [&_textarea]:border-slate-300 [&_textarea]:p-2">
      <Link href="/admin">← InvoiceX operations</Link>
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="text-2xl font-semibold">Paddle Remote Payments</h1>
        <span className="rounded-full bg-teal-100 px-3 py-1 uppercase text-teal-900">
          {cfg.mode}
        </span>
        <span>All times UTC</span>
      </div>
      <nav className="flex flex-wrap gap-5">
        <Link href={path}>Remote orders</Link>
        <Link href={path + "?tab=clients"}>Authorized clients</Link>
        <Link href={path + "?tab=settings"}>Paddle settings</Link>
      </nav>
      {q.message && q.sig === tag(token + q.message) && (
        <p role="status" className="rounded-lg bg-teal-50 p-4">
          {q.message}
        </p>
      )}
      {q.tab === "clients" ? (
        <Clients token={token} revision={cfg.revision} />
      ) : q.tab === "settings" ? (
        <section className={panel + " space-y-5 wrap-anywhere"}>
          <h2>Paddle settings</h2>
          <p>Default Payment Link · {pay}</p>
          <p>Webhook URL · {webhook}</p>
          <p>
            {live
              ? configured
                ? "Live credentials supplied by Vercel Production."
                : "Check the Live configuration in Vercel Production."
              : configured
                ? "Credentials stored. Blank fields keep existing values in the same environment."
                : "Credentials required."}{" "}
            Last successful test {when(cfg.tested_at)}
          </p>
          {live ? (
            <p>
              API testing does not open checkout. Live orders require a separate
              database approval and a successful store connection.
            </p>
          ) : (
            <Form token={token} action="settings">
              <input type="hidden" name="revision" value={cfg.revision} />
              <label>
                Environment
                <select name="mode" defaultValue={cfg.mode}>
                  <option value="sandbox">Sandbox</option>
                  <option value="live" disabled>
                    Live · Production only
                  </option>
                </select>
              </label>
              <p>Use test credentials on isolated databases only.</p>
              {[
                ["key", "API key"],
                ["token", "Client-side token"],
                ["webhook", "Webhook secret"],
              ].map(([k, label]) => (
                <label key={k}>
                  {label}
                  <input type="password" autoComplete="new-password" name={k} />
                </label>
              ))}
              <button>Save settings</button>
            </Form>
          )}
          <Form token={token} action="test">
            <button>Test API Connection</button>
          </Form>
        </section>
      ) : q.id && /^[1-9]\d{0,8}$/.test(q.id) ? (
        <Detail id={Number(q.id)} token={token} mode={cfg.mode} />
      ) : (
        <Orders q={q} mode={cfg.mode} />
      )}
    </main>
  );
}
