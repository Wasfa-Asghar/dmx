import { issueKey, revokeKey, setActive } from "@/lib/paddle/connect";
import { getAdminSession, logAdminAction } from "@/lib/admin-auth";
import {
  bytes,
  secure,
  check,
  tag,
  site,
  equal,
  limited,
  settings,
  sql,
  Fault,
} from "@/lib/paddle/core";
import { csrf, saveConfig, saveClient } from "@/lib/paddle/admin";
import { manual } from "@/lib/paddle/worker";
import { testConnection } from "@/lib/paddle/paddle";
export const maxDuration = 40;
export async function POST(r: Request) {
  let token = "",
    message = "Saved.",
    tab = "orders",
    id = "";
  try {
    secure(r);
    const session = await getAdminSession();
    check(
      session?.role === "superadmin" &&
        r.headers.get("origin") === site &&
        r.headers.get("content-type")?.split(";")[0] ===
          "application/x-www-form-urlencoded",
      "auth",
      "Forbidden.",
      403,
    );
    await limited("admin:" + session.sessionId, 60);
    const f = new URLSearchParams((await bytes(r, 96000)).toString("utf8"));
    token = csrf(session.sessionId);
    check(equal(token, f.get("csrf") || ""), "auth", "Forbidden.", 403);
    const action = f.get("action") || "";
    check(
      [
        "settings",
        "client",
        "test",
        "verify",
        "retry",
        "issue",
        "revoke",
        "toggle",
      ].includes(action),
      "action",
      "Invalid action.",
    );
    tab = ["client", "issue", "revoke", "toggle"].includes(action)
      ? "clients"
      : ["settings", "test"].includes(action)
        ? "settings"
        : "orders";
    if (tab === "orders" && /^\d{1,10}$/.test(f.get("id") || ""))
      id = f.get("id")!;
    await logAdminAction({
      adminId: session.adminId,
      action: "paddle.request." + action,
      entityType: "paddle",
      entityId: id || undefined,
    });
    if (action === "settings") await saveConfig(f);
    else if (action === "issue") {
      await limited("issue:" + session.adminId, 10);
      const { key, origin, expires } = await issueKey(f);
      // This one-time response contains only a canonical HTTPS origin, fixed-format
      // random key and UTC timestamp. No redirect parameters, scripts or analytics.
      return new Response(
        `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Secure connection key | InvoiceX</title>
        <style>body{background:#f4f8f9;color:#0b1f24;font:16px/1.55 system-ui;margin:0;padding:6vh 16px}
        main{background:white;max-width:660px;margin:auto;border-radius:20px;border:1px solid #d8e0ec;padding:clamp(20px,5vw,40px);overflow-wrap:anywhere}
        strong,a{color:#095a61}h1{font-size:1.55rem;margin:1em 0 .3em}code{display:block;font-size:15px;padding:16px;background:#eff9f8;border-radius:10px;user-select:all}p{margin:12px 0 24px}a{font-weight:600}</style>
        </head><body><main><strong>InvoiceX · Authorized clients</strong>
        <h1>Secure connection key</h1>
        <p>For <b>${origin}</b> only. This key expires at ${expires.slice(0, 19).replace("T", " ")} UTC or after one successful connection.</p>
        <label>Payment Server URL</label><code>${site}</code>
        <p>Secure Connection Key</p><code>${key}</code>
        <p>Copy both values into the authorized WooCommerce plugin. This key is shown once. Share privately and close this page when finished.</p>
        <a href="/admin/paddle?tab=clients">Back to authorized clients</a></main></body></html>`,
        {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": "noindex, nofollow",
            "Content-Security-Policy":
              "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
          },
        },
      );
    } else if (action === "revoke") {
      await revokeKey(f.get("invite") || "");
      message = "Connection key revoked.";
    } else if (action === "toggle") {
      await setActive(f);
      message =
        f.get("active") === "yes"
          ? "Client enabled. Run a new store health check."
          : "Client disabled.";
    } else if (action === "client") {
      check(
        Number(f.get("revision")) > 0,
        "client",
        "Use a connection key to register a new website.",
      );
      await saveClient(f);
    } else if (action === "test") {
      const cfg = await settings();
      await testConnection(cfg);
      await sql`update ixp.settings set tested_at=now() where revision=${cfg.revision}`;
      message = "Connected. The default payment link matches.";
    } else {
      await manual(Number(id), action === "retry", f.get("txn")?.trim() || "");
      message = "Check the latest verification and callback history below.";
    }
  } catch (e) {
    if (e instanceof Fault && [403, 404].includes(e.status))
      return new Response(null, { status: e.status });
    message =
      e instanceof Fault
        ? e.message
        : "Request failed. Check configuration, unique client secrets and database connectivity.";
  }
  if (!token) return new Response(null, { status: 503 });
  return Response.redirect(
    site +
      "/admin/paddle?" +
      new URLSearchParams({ tab, id, message, sig: tag(token + message) }),
    303,
  );
}
