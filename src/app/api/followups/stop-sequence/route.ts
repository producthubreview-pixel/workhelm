import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";

// Owner-initiated whole-sequence stop (Phase 1). Cancels every pending
// automation draft of one follow-up sequence - the estimate sequence for
// estimateId, or the lead sequence for leadId - and stamps the stop reason.
// Completed history is never touched. Scoped to the session owner.
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const estimateId = typeof body?.estimateId === "string" ? body.estimateId : null;
  const leadId = typeof body?.leadId === "string" ? body.leadId : null;
  if ((!estimateId && !leadId) || (estimateId && leadId)) {
    return NextResponse.json(
      { error: "Provide exactly one of estimateId or leadId" },
      { status: 400 }
    );
  }

  const userId = session.user.id;
  // Ownership of the target is enforced by scoping every write to userId and
  // by verifying the parent entity belongs to this account.
  if (estimateId) {
    const est = await db.estimate.findUnique({ where: { id: estimateId }, select: { userId: true } });
    if (!est || est.userId !== userId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
  } else {
    const lead = await db.lead.findUnique({ where: { id: leadId! }, select: { userId: true } });
    if (!lead || lead.userId !== userId) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
  }

  const cancelled = await db.followUp.updateMany({
    where: {
      userId,
      status: "OPEN",
      id: { startsWith: "draftfu_" },
      ...(estimateId ? { estimateId } : { leadId, estimateId: null }),
    },
    data: {
      status: "CANCELLED",
      approvedAt: null,
      stoppedReason: "OWNER_STOPPED",
    },
  });

  await db.activityLog.create({
    data: {
      userId,
      kind: "SEQUENCE_STOPPED",
      detail: `You stopped the ${estimateId ? "estimate" : "lead"} follow-up sequence. ${cancelled.count} pending follow-up(s) were cancelled.`,
      estimateId,
      leadId,
    },
  });

  return NextResponse.json({ ok: true, cancelled: cancelled.count });
}
