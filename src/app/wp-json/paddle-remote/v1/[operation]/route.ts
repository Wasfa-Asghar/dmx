import { after } from "next/server";
import { handle } from "@/lib/paddle/routes";
import { run } from "@/lib/paddle/worker";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ operation: string }> },
) {
  const { operation } = await ctx.params;
  const response = await handle(request, operation);
  if (operation === "webhook" && response.ok) {
    // The signed event and due time are already committed. Cron recovers
    // interrupted work and retries deliveries after their backoff expires.
    after(async () => {
      try {
        await run();
      } catch {
        console.error("Paddle reconciliation deferred to the scheduled worker.");
      }
    });
  }
  return response;
}
