import { secure, site, json, error, check } from "@/lib/paddle/core";
import { lookup } from "@/lib/paddle/checkout";
export async function GET(r: Request) {
  try {
    secure(r);
    const params = new URL(r.url).searchParams,
      txn = params.get("_ptxn") || "";
    const data = await lookup(txn);
    check(data, "order", "Payment link unavailable.", 404);
    const { o, urls } = data;
    const ready = o.state === "completed" && o.verified && o.delivered;
    if (params.has("poll"))
      return json({
        ready: !!ready,
        review: o.state === "review" || o.state === "canceled",
      });
    const target = ready
      ? urls.return_url
      : params.has("cancel")
        ? urls.cancel_url
        : site + "/paddle-remote-pay?_ptxn=" + txn + "&prps_done=1";
    return new Response(null, {
      status: 303,
      headers: {
        Location: target,
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (e) {
    return error(e);
  }
}
