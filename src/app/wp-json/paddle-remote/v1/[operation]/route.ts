import { handle } from "@/lib/paddle/routes";
export const runtime = "nodejs";
export async function POST(
  request: Request,
  ctx: { params: Promise<{ operation: string }> },
) {
  return handle(request, (await ctx.params).operation);
}
