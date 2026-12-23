import { secure, check, equal, json, error } from "@/lib/paddle/core";
import { run } from "@/lib/paddle/worker";
export const maxDuration = 60;
export async function GET(r: Request) {
  try {
    secure(r);
    const key = process.env.CRON_SECRET;
    check(
      key &&
        key.length >= 32 &&
        equal(r.headers.get("authorization") || "", "Bearer " + key),
      "auth",
      "Unauthorized.",
      403,
    );
    return json({ processed: await run() });
  } catch (e) {
    return error(e);
  }
}
