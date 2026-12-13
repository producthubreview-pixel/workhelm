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
  const now = new Date();
  const h = schedulerHealth(row?.lastFinishedAt ?? null, now);
  const recentAttempt = schedulerHealth(row?.claimedAt ?? null, now).ok;
  // Read the persisted outcome only when idle; an active token is a UUID.
  const finishedOutcome = !row?.busy ? row?.claimToken : null;
  const state = finishedOutcome === "failed" && recentAttempt ? "failed"
    : !h.ok ? "missed"
    : row?.busy ? "running"
    : finishedOutcome === "zero_eligible" ? "zero_eligible"
    : finishedOutcome === "processed" ? "processed"
    : "healthy_legacy";
  const ok = state !== "failed" && state !== "missed";
  return NextResponse.json(
    { ok, state, lastFinishedAt: row?.lastFinishedAt ?? null, ageMinutes: h.ageMinutes, staleAfterMinutes: SCHEDULER_STALE_MINUTES },
    { status: ok ? 200 : 503 }
  );
}
