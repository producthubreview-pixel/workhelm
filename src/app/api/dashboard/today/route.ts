import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userId = session.user.id;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);

  const [
    newLeads,
    followUpsDueToday,
    overdueFollowUps,
    estimatesAwaiting,
    recentActivity,
    // counts for summary bar
    newLeadsCount,
    followUpsDueCount,
    overdueFollowUpsCount,
    estimatesAwaitingCount,
    automationNotices,
  ] = await Promise.all([
    // New leads not yet contacted
    db.lead.findMany({
      where: { userId, status: "NEW" },
      orderBy: { createdAt: "desc" },
      take: 5,
    }),

    // Follow-ups due today with related entities
    db.followUp.findMany({
      where: {
        userId,
        status: "OPEN",
        dueAt: { gte: today, lt: tomorrow },
      },
      include: {
        lead: { select: { firstName: true, lastName: true } },
        customer: { select: { name: true } },
        estimate: { select: { title: true } },
      },
      orderBy: { dueAt: "asc" },
    }),

    // Overdue follow-ups
    db.followUp.findMany({
      where: {
        userId,
        status: "OPEN",
        dueAt: { lt: today },
      },
      include: {
        lead: { select: { firstName: true, lastName: true } },
        customer: { select: { name: true } },
        estimate: { select: { title: true } },
      },
      orderBy: { dueAt: "asc" },
    }),

    // Estimates awaiting response
    db.estimate.findMany({
      where: {
        userId,
        status: { in: ["SENT", "FOLLOW_UP_DUE"] },
      },
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
    }),

    // Recently updated opportunities (active leads only)
    db.lead.findMany({
      where: { userId, status: { notIn: ["WON", "LOST"] } },
      orderBy: { updatedAt: "desc" },
      take: 5,
    }),

    // Counts
    db.lead.count({ where: { userId, status: "NEW" } }),
    db.followUp.count({
      where: { userId, status: "OPEN", dueAt: { gte: today, lt: tomorrow } },
    }),
    db.followUp.count({
      where: { userId, status: "OPEN", dueAt: { lt: today } },
    }),
    db.estimate.count({
      where: { userId, status: { in: ["SENT", "FOLLOW_UP_DUE"] } },
    }),

    // Automation notices for Today: replies that stopped a sequence, opt-outs
    // (unsubscribe / bounce / complaint), and failed deliveries - newest
    // first, last 7 days. Read-only surfacing of the audit trail.
    db.activityLog.findMany({
      where: {
        userId,
        kind: {
          in: [
            "REPLY_RECEIVED",
            "UNSUBSCRIBED",
            "BOUNCE_OPTOUT",
            "COMPLAINT_OPTOUT",
            "SEND_FAILED",
            "DRAFT_FAILED",
            // Uncertain deliveries held for owner review (never auto-resent)
            // and scheduling recovery events - surfaced, not a new screen.
            "UNKNOWN_OUTCOME",
            "AUTOMATION_RECOVERED",
          ],
        },
        createdAt: { gte: new Date(Date.now() - 7 * 86400000) },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
  ]);

  return NextResponse.json({
    newLeads,
    followUpsDueToday,
    overdueFollowUps,
    estimatesAwaiting,
    recentActivity,
    counts: {
      newLeads: newLeadsCount,
      followUpsDue: followUpsDueCount,
      overdueFollowUps: overdueFollowUpsCount,
      estimatesAwaiting: estimatesAwaitingCount,
    },
    automationNotices,
  });
}
