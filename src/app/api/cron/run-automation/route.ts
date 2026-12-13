import { NextResponse } from "next/server";
import { timingSafeEqual, randomUUID } from "crypto";
import { db } from "@/lib/db";
import { runAutomationTick } from "@/lib/automation";
import { purgeExpiredInboundReplies } from "@/lib/inbound-reply-forward";

// Scheduled and manual requests share one at-most-once UTC-hour claim.
// Keep the claim timestamp after finishing, even on failure. A retry in the
// same hour is a no-op; the next hour reconciles current work, not old runs.
const LOCK_ID = "cron-run-automation";
// Use a shorter function limit than the stale takeover window so the next
// hour can recover an abandoned lock without overlapping a live invocation.
export const maxDuration = 300;
const STALE_LOCK_MS = 10 * 60 * 1000;
const UTC_HOUR_MS = 60 * 60 * 1000;

async function handle(req: Request) {
  if (process.env.FOLLOWUP_AUTOSEND_ENABLED !== "true") return NextResponse.json({ disabled: true }, { status: 404 });
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { disabled: true, message: "Scheduler entry point is not configured (WORKHELM_CRON_SECRET unset)." },
      { status: 404 }
    );
  }
  const header = req.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const allow = (process.env.WORKHELM_CRON_USER_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (!allow.length) return NextResponse.json({ disabled: true }, { status: 404 });
  const now = new Date();
  const slotStart = new Date(Math.floor(now.getTime() / UTC_HOUR_MS) * UTC_HOUR_MS);
  // Ensure the single lock row exists before the conditional claim; without
  // this upsert a missing row makes updateMany match 0 rows and the route
  // would report a false 409 RUN_IN_PROGRESS forever.
  await db.schedulerLock.upsert({
    where: { id: LOCK_ID },
    create: { id: LOCK_ID, busy: false },
    update: {},
  });
  // Read the prior state first so a takeover can be audited accurately.
  const prior = await db.schedulerLock.findUnique({ where: { id: LOCK_ID } });
  // Ownership token: fresh UUID per claim. The release below only matches
  // this token, so a stalled older worker's finally cannot clear a NEWER
  // claim. claimedAt alone is not unique enough to serve as the token.
  const claimToken = randomUUID();
  const claimed = await db.schedulerLock.updateMany({
    where: {
      id: LOCK_ID,
      AND: [
        { OR: [{ claimedAt: null }, { claimedAt: { lt: slotStart } }] },
        { OR: [
          { busy: false },
          { claimedAt: null },
          { claimedAt: { lt: new Date(now.getTime() - STALE_LOCK_MS) } },
        ] },
      ],
    },
    data: { busy: true, claimedAt: now, claimToken },
  });
  if (claimed.count === 0) {
    const current = await db.schedulerLock.findUnique({ where: { id: LOCK_ID } });
    if (current?.claimedAt && current.claimedAt >= slotStart) {
      return NextResponse.json({ ran: false, duplicate: true, slot: slotStart.toISOString() });
    }
    return NextResponse.json(
      { error: "A scheduled run is already in progress.", code: "RUN_IN_PROGRESS" },
      { status: 409 }
    );
  }
  // We took over a lock the previous run never released: that run was
  // interrupted (or abnormally slow). Surface it per tenant after the tick.
  const recoveredInterrupted = prior?.busy === true;
  const recoveredLegacy = recoveredInterrupted && prior?.claimedAt == null;
  let outcome: "failed" | "zero_eligible" | "processed" = "failed";
  try {
    await purgeExpiredInboundReplies();
    const enabled = await db.automationSetting.findMany({
      where: { automationEnabled: true },
      select: { userId: true },
    });
    // Tenant scope: fail closed unless WORKHELM_CRON_USER_IDS lists explicit
    // user IDs (comma-separated). Without it, a tick would sweep EVERY
    // automation-enabled tenant; the staging proof covers one designated
    // synthetic tenant only.
    const scoped = enabled.filter((row) => allow.includes(row.userId));
    const results = [];
    for (const row of scoped) {
      try {
        const r = await runAutomationTick(row.userId, "cron");
        results.push({ userId: row.userId, ...r });
      } catch (err) {
        console.error(`[cron] tick failed for tenant ${row.userId}:`, err);
        results.push({ userId: row.userId, ran: false, error: "tick failed; see server log" });
      }
    }
    if (recoveredInterrupted) {
      // One recovery notice per scoped tenant, with that tenant's own counts
      // only (no cross-account aggregation). Recovered drafts were re-checked
      // against current customer/estimate state by the tick's normal guard
      // chain; uncertain deliveries stay held and are never auto-resent.
      for (const r of results) {
        if (!r.ran) continue;
        const reclaimed = "reclaimedStale" in r ? (r.reclaimedStale ?? 0) : 0;
        const held = "heldUnknown" in r ? (r.heldUnknown ?? 0) : 0;
        await db.activityLog.create({
          data: {
            userId: r.userId,
            kind: "AUTOMATION_RECOVERED",
            detail:
              `Automation recovered: a previous scheduled run did not finish${recoveredLegacy ? " (legacy lock from before recovery tracking)" : ""}, ` +
              `so this run took over. ${reclaimed} interrupted follow-up${reclaimed === 1 ? "" : "s"} re-checked against the latest customer status and processed safely. ` +
              `${held} uncertain deliver${held === 1 ? "y" : "ies"} remain${held === 1 ? "s" : ""} held for your review - nothing was resent automatically.`,
          },
        });
      }
    }
    const succeeded = results.every((r) => r.ran);
    if (succeeded) outcome = results.length ? "processed" : "zero_eligible";
    return NextResponse.json(
      { ran: true, ok: succeeded, outcome, slot: slotStart.toISOString(), tenants: results.length, results },
      { status: succeeded ? 200 : 503 },
    );
  } finally {
    // Token-fenced release: only the current claim owner releases the lock.
    await db.schedulerLock.updateMany({
      where: { id: LOCK_ID, claimToken },
      // When idle this column holds a fixed outcome, never an active UUID.
      data: { busy: false, claimToken: outcome, ...(outcome !== "failed" ? { lastFinishedAt: new Date() } : {}) },
    });
  }
}

// Vercel Cron and most schedulers issue GET; POST accepted for manual owner
// invocation with the same secret.
export async function GET(req: Request) { return handle(req); }
export async function POST(req: Request) { return handle(req); }
