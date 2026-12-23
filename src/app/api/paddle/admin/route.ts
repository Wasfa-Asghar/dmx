import { setActive } from "@/lib/paddle/connect";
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
import { csrf, saveConfig } from "@/lib/paddle/admin";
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
      ["settings", "test", "verify", "retry", "toggle"].includes(action),
      "action",
      "Invalid action.",
    );
    tab =
      action === "toggle"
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
    else if (action === "toggle") {
      await setActive(f);
      message =
        f.get("active") === "yes"
          ? "Client enabled. Run a new store health check."
          : "Client disabled.";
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
        : "Request failed. Check configuration and database connectivity.";
  }
  if (!token) return new Response(null, { status: 503 });
  return Response.redirect(
    site +
      "/admin/paddle?" +
      new URLSearchParams({ tab, id, message, sig: tag(token + message) }),
    303,
  );
}
