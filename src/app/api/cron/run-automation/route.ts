import { NextResponse } from "next/server";
import { timingSafeEqual, randomUUID } from "crypto";
import { db } from "@/lib/db";
import { runAutomationTick } from "@/lib/automation";
import { purgeExpiredInboundReplies } from "@/lib/inbound-reply-forward";
import { isOutboundEmailEnabled } from "@/lib/email";

// Scheduler ENTRY POINT - preparation only, FAIL CLOSED by default.
//
// This route does nothing unless BOTH hold:
//   1. WORKHELM_CRON_SECRET is set in the environment (owner decision), and
//   2. the request carries "Authorization: Bearer <the same value>".
// Without the secret configured it returns 404 disabled. No scheduler is
// registered anywhere in this build - no vercel.json cron, no external cron -
// so nothing calls this route until the owner provisions one. Activating a
// scheduler is a separate owner decision, not part of this groundwork.
//
// Even when reached, runAutomationTick only creates drafts and records
// SIMULATED deliveries (status stamps + audit entries). No real message is
// ever composed or sent; real delivery does not exist in this build. The
// tick's opt-out, business-hours, atomic daily-cap, approval, and dedupe
// guards are shared with the manual path and apply unchanged.
//
// Concurrency: a single SchedulerLock row (conditional busy claim, same
// pattern as the demo-scenario mutex) makes overlapping authorized
// invocations fail fast with 409 instead of running ticks twice. One
// tenant's tick failure is caught and reported per-tenant; the remaining
// tenants still run.
const LOCK_ID = "cron-run-automation";
// A claimed lock older than this is treated as STALE (the claiming run was
// interrupted or is abnormally slow - healthy ticks hold it for seconds).
// Stale is not proof of death; the row-level lease CAS + generation fencing
// in automation.ts is the dispatch guard if the old worker is merely slow.
// Kept below the 15-minute scheduler interval so the NEXT scheduled run
// recovers; if the scheduler itself stops firing, nothing here detects it.
const STALE_LOCK_MS = 10 * 60 * 1000;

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
  const diagDrafts = await db.followUp.findMany({ where: { userId: "c52d3049-72c4-4282-bb55-afa9d6b547d9", status: "OPEN", title: { startsWith: "[DRAFT] " } }, select: { id: true, dueAt: true, deliveryOutcome: true, approvedAt: true } });
  const envDiag = { dueDrafts: diagDrafts.map((d) => ({ id: d.id.slice(0, 24), dueAt: d.dueAt, outcome: d.deliveryOutcome, approved: !!d.approvedAt })), realEmail: process.env.FOLLOWUP_REAL_EMAIL_ENABLED === "true", outbound: isOutboundEmailEnabled(), testRecipients: (process.env.EMAIL_TEST_RECIPIENT ?? "").split(",").map((x) => x.trim()).filter(Boolean).length, resendKey: !!process.env.RESEND_API_KEY, provider: process.env.INBOUND_REPLY_PROVIDER ?? null };
  const allow = (process.env.WORKHELM_CRON_USER_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
  if (!allow.length) return NextResponse.json({ disabled: true }, { status: 404 });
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
      OR: [
        { busy: false },
        // Stale takeover: the previous claim is older than any healthy run.
        { busy: true, claimedAt: { lt: new Date(Date.now() - STALE_LOCK_MS) } },
        // Legacy: a busy lock with no claim timestamp predates token-based
        // locking. Recoverable: it is a crash remnant, or a rolling-deploy
        // edge that the row-level fencing still guards.
        { busy: true, claimedAt: null },
      ],
    },
    data: { busy: true, claimedAt: new Date(), claimToken },
  });
  if (claimed.count === 0) {
    return NextResponse.json(
      { error: "A scheduled run is already in progress.", code: "RUN_IN_PROGRESS" },
      { status: 409 }
    );
  }
  // We took over a lock the previous run never released: that run was
  // interrupted (or abnormally slow). Surface it per tenant after the tick.
  const recoveredInterrupted = prior?.busy === true;
  const recoveredLegacy = recoveredInterrupted && prior?.claimedAt == null;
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
    return NextResponse.json({ ran: true, tenants: results.length, results, envDiag });
  } finally {
    // Token-fenced release: only the current claim owner releases the lock.
    await db.schedulerLock.updateMany({
      where: { id: LOCK_ID, claimToken },
      data: { busy: false, claimedAt: null, claimToken: null, lastFinishedAt: new Date() },
    });
  }
}

// Vercel Cron and most schedulers issue GET; POST accepted for manual owner
// invocation with the same secret.
export async function GET(req: Request) { return handle(req); }
export async function POST(req: Request) { return handle(req); }
