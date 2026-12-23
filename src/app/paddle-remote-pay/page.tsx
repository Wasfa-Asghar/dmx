import Link from "next/link";
import { Logo } from "@/components/brand/logo";
import { LockKeyhole } from "lucide-react";
import { money, enabled } from "@/lib/paddle/core";
import { lookup } from "@/lib/paddle/checkout";
import { notFound, redirect } from "next/navigation";
import Checkout from "./checkout";
export const metadata = {
  title: "Secure payment | InvoiceX",
  robots: { index: false, follow: false },
};
export default async function Pay({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!enabled()) notFound();
  const q = await searchParams,
    txn = typeof q._ptxn === "string" ? q._ptxn : "";
  const data = await lookup(txn).catch(() => null);
  const path = "/api/paddle/return?_ptxn=" + encodeURIComponent(txn);
  const o = data?.o;
  if (o?.state === "completed" && o.delivered) redirect(path);
  const wait =
    q.prps_done !== undefined ||
    o?.state === "processing" ||
    o?.state === "completed";
  return (
    <main className="mx-auto flex min-h-svh max-w-lg flex-col justify-center gap-6 px-4 py-10 text-[#0b1f24]">
      <Logo href={null} size="lg" className="self-center" />
      <section className="rounded-3xl border border-[#d8e0ec] bg-white p-6 shadow-sm sm:p-9">
        <div className="flex items-center gap-3">
          <LockKeyhole className="size-5 text-[#0e7c86]" />
          <h1 className="text-2xl font-semibold tracking-tight">
            Secure payment
          </h1>
        </div>
        {o && data ? (
          <>
            <p className="mt-2 text-sm text-slate-600">
              InvoiceX-{o.id} · One-time purchase
            </p>
            <div className="my-6 divide-y divide-slate-100 border-y border-slate-200">
              {o.items.map(({ price, quantity }, i) => (
                <div
                  key={i}
                  className="flex justify-between gap-4 py-4 text-sm"
                >
                  <div className="min-w-0 wrap-anywhere">
                    <strong>InvoiceX × {quantity}</strong>
                    <p className="mt-1 text-slate-600">
                      {price.product.description}
                    </p>
                  </div>
                  <div className="tabular-nums">
                    {money(Number(price.unit_price.amount) * quantity)}
                  </div>
                </div>
              ))}
            </div>
            <div className="mb-6 flex flex-wrap items-baseline justify-between gap-2">
              <strong>Total</strong>
              <strong className="text-2xl tabular-nums">
                {o.currency} {money(o.amount)}
              </strong>
            </div>
            {["review", "canceled", "creating"].includes(o.state) ? (
              <p role="alert">
                This payment is unavailable. Please contact the store before
                trying again.
              </p>
            ) : (
              <Checkout
                token={wait ? "" : data.cfg.token}
                sandbox={o.mode === "sandbox"}
                txn={txn}
                wait={wait}
              />
            )}
            <a
              className="mt-5 block text-center text-sm font-medium text-[#095a61] underline"
              href={path + "&cancel=1"}
            >
              Return to store
            </a>
          </>
        ) : (
          <p className="mt-5">
            Open the secure link supplied by your store. If it has expired,
            contact the store for help.
          </p>
        )}
      </section>
      <p className="text-center text-sm text-slate-600">
        Payment details are handled securely by Paddle.
      </p>
      <nav className="flex justify-center gap-5 text-sm text-[#095a61]">
        <Link href="/terms">Terms</Link>
        <Link href="/privacy">Privacy</Link>
        <Link href="/contact">Support</Link>
      </nav>
    </main>
  );
}
