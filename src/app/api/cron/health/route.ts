import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { db } from "@/lib/db";
import { SCHEDULER_STALE_MINUTES, schedulerHealth } from "@/lib/scheduler-health";

// Missed-run monitor target. Same bearer secret as the scheduler route (fail
// closed without it). Returns 200 when the last scheduled run finished within
// the allowed window and 503 otherwise, so any external uptime check that can
// send a header can alert on it. Returns no tenant or customer data.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return NextResponse.json({ disabled: true }, { status: 404 });
  const a = Buffer.from(req.headers.get("authorization") ?? "");
  const b = Buffer.from(`Bearer ${secret}`);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const row = await db.schedulerLock.findUnique({ where: { id: "cron-run-automation" } });
  const h = schedulerHealth(row?.lastFinishedAt ?? null, new Date());
  return NextResponse.json(
    { ok: h.ok, lastFinishedAt: row?.lastFinishedAt ?? null, ageMinutes: h.ageMinutes, staleAfterMinutes: SCHEDULER_STALE_MINUTES },
    { status: h.ok ? 200 : 503 }
  );
}
