import { verifyStore } from "@/lib/paddle/delivery";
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
  type Client,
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
      ["settings", "test", "verify", "retry", "toggle", "approve"].includes(
        action,
      ),
      "action",
      "Invalid action.",
    );
    tab = ["approve", "toggle"].includes(action)
      ? "clients"
      : ["settings", "test"].includes(action)
        ? "settings"
        : "orders";
    if (tab === "clients" && /^[a-z0-9_-]{1,64}$/.test(f.get("id") || ""))
      id = f.get("id")!;
    if (tab === "orders" && /^\d{1,10}$/.test(f.get("id") || ""))
      id = f.get("id")!;
    await logAdminAction({
      adminId: session.adminId,
      action: "paddle.request." + action,
      entityType: "paddle",
      entityId: id || undefined,
    });
    if (action === "settings") await saveConfig(f);
    else if (action === "approve" || action === "toggle") {
      const [c] = await sql<
        Client[]
      >`select * from ixp.clients where id=${id} and revision::text=${f.get("revision") || ""}`;
      check(c, "client", "Store changed. Refresh the list.", 409);
      const enable = f.get("active") === "yes";
      const pending = c.secret === "shared-pending";
      check(
        (action === "approve") === pending &&
          enable !== c.active &&
          (enable || f.get("active") === "no"),
        "client",
        "Invalid store action.",
        409,
      );
      const verify = enable && (pending || c.secret === "shared-v2");
      const pin = verify ? await verifyStore(c) : null;
      const updated =
        await sql`update ixp.clients set active=${enable},revision=revision+1,connected=null,
         secret=case when ${verify} then 'shared-v2' else secret end,
         secret_tag=coalesce(${pin},secret_tag)
         where id=${id} and revision=${c.revision} and active=${c.active} returning id`;
      check(updated.length, "client", "Store changed. Refresh the list.", 409);
      message = pending
        ? "Store verified and approved. Payment permissions are unchanged."
        : enable
          ? "Store enabled."
          : "Store disabled.";
      id = "";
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
      new URLSearchParams({
        tab,
        id: tab === "orders" ? id : "",
        message,
        sig: tag(token + message),
      }),
    303,
  );
}
