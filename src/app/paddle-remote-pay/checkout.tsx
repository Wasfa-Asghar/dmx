"use client";
import { useEffect, useRef, useState } from "react";
import Script from "next/script";
import { LoaderCircle } from "lucide-react";
type SDK = {
  Environment: { set: (mode: "sandbox") => void };
  Initialize: (opts: {
    token: string;
    checkout: { settings: object };
    eventCallback: (e: { name: string }) => void;
  }) => void;
  Checkout: { open: (opts: { transactionId: string }) => void };
};
function sdk() {
  return (window as unknown as Window & { Paddle: SDK }).Paddle;
}
export default function Checkout({
  token,
  sandbox,
  txn,
  wait,
}: {
  token: string;
  sandbox: boolean;
  txn: string;
  wait: boolean;
}) {
  const init = useRef(false),
    done = useRef(false),
    loaded = useRef(false);
  const [status, setStatus] = useState(
    wait ? "Verifying payment with your store…" : "Opening secure checkout…",
  );
  const [busy, setBusy] = useState(true);
  const path = "/api/paddle/return?_ptxn=" + txn;
  useEffect(() => {
    if (!wait) {
      const timeout = setTimeout(() => {
        if (loaded.current) return;
        setBusy(false);
        setStatus("If checkout did not open, try again.");
      }, 15000);
      return () => clearTimeout(timeout);
    }
    let canceled = false,
      n = 0,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const r = await fetch(path + "&poll=1", {
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        const data = await r.json();
        if (canceled) return;
        if (data.ready) {
          location.replace(path);
          return;
        }
        if (data.review) {
          setBusy(false);
          setStatus(
            "Contact your store to check the payment. Please do not pay again.",
          );
          return;
        }
      } catch {}
      if (canceled) return;
      if (++n < 55) timer = setTimeout(poll, 3000);
      else {
        setBusy(false);
        setStatus(
          "Confirmation is taking longer than usual. Check your order with the store before paying again.",
        );
      }
    }
    void poll();
    return () => {
      canceled = true;
      clearTimeout(timer);
    };
  }, [wait, path]);
  function fail() {
    loaded.current = true;
    setBusy(false);
    setStatus("Checkout could not load. Check your connection and try again.");
  }
  function open() {
    if (init.current) return;
    try {
      const p = sdk();
      if (sandbox) p.Environment.set("sandbox");
      const successUrl =
        location.origin + "/paddle-remote-pay?_ptxn=" + txn + "&prps_done=1";
      // Paddle opens _ptxn automatically. A second Checkout.open here would race it.
      p.Initialize({
        token,
        checkout: {
          settings: {
            displayMode: "overlay",
            showAddDiscounts: false,
            successUrl,
          },
        },
        eventCallback(e) {
          if (e.name === "checkout.completed") {
            done.current = true;
            location.replace(successUrl);
          }
          if (e.name === "checkout.closed" && !done.current)
            location.replace(path + "&cancel=1");
          if (e.name === "checkout.loaded") {
            loaded.current = true;
            setBusy(false);
            setStatus("Complete your payment in the Paddle window.");
          }
          if (
            e.name === "checkout.error" ||
            e.name === "checkout.payment.failed"
          ) {
            setBusy(false);
            setStatus(
              "Payment could not be completed. Check your details in Paddle.",
            );
          }
        },
      });
      init.current = true;
    } catch {
      fail();
    }
  }
  return (
    <>
      {!wait && (
        <Script
          src="https://cdn.paddle.com/paddle/v2/paddle.js"
          onReady={open}
          onError={fail}
        />
      )}
      <p
        className="flex items-center gap-2 rounded-xl bg-[#e8f7f6] p-4 text-sm text-[#095a61]"
        role="status"
      >
        {busy && <LoaderCircle className="size-5 shrink-0 animate-spin" />}
        {status}
      </p>
      {!busy && (
        <button
          className="mt-4 w-full rounded-xl bg-[#0e7c86] px-4 py-3 font-semibold text-white hover:bg-[#095a61]"
          onClick={() => {
            if (wait || !init.current) location.reload();
            else
              try {
                sdk().Checkout.open({ transactionId: txn });
              } catch {
                fail();
              }
          }}
        >
          {wait ? "Check again" : "Open secure checkout"}
        </button>
      )}
    </>
  );
}
