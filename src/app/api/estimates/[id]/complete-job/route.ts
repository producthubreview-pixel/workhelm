import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";

// POST /api/estimates/[id]/complete-job
// Marks the work on an ACCEPTED estimate as finished. Job completion is a
// separate fact from the sales status: the estimate stays ACCEPTED (so won
// counts and accepted value are unaffected), jobCompletedAt records when the
// work was done. Any remaining sales follow-ups for the contact stop.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const estimate = await db.estimate.findUnique({ where: { id } });
  if (!estimate || estimate.userId !== session.user.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (estimate.status !== "ACCEPTED") {
    return NextResponse.json(
      { error: "Only an accepted estimate can be marked as job completed." },
      { status: 409 }
    );
  }
  if (estimate.jobCompletedAt) {
    return NextResponse.json(
      { error: "Job is already marked completed.", jobCompletedAt: estimate.jobCompletedAt },
      { status: 409 }
    );
  }

  // "Sales follow-up" here means the two kinds the system itself creates:
  // sequenced automation drafts ([DRAFT] title) and the auto-created
  // "Estimate follow-up" reminder rows (templateCategory FOLLOW_UP).
  // Owner-authored manual tasks have no templateCategory and keep their
  // custom titles, and review-request drafts are post-sale, so both stay
  // untouched. The deterministic draft ids stay occupied, so no status
  // change can restart an old sequence.
  const cancelWhere: Prisma.FollowUpWhereInput = {
    userId: session.user.id,
    status: "OPEN",
    AND: [
      {
        OR: [
          { title: { startsWith: "[DRAFT] " } },
          { templateCategory: "FOLLOW_UP" as const },
        ],
        // Review requests are post-sale: exclude them even when their title
        // also starts with [DRAFT]. NULL-safe (SQL NOT IN skips NULL rows).
        AND: [
          {
            OR: [
              { templateCategory: null },
              { templateCategory: { notIn: ["REVIEW_REQUEST"] } },
            ],
          },
        ],
      },
      {
        OR: [
          { estimateId: id },
          ...(estimate.leadId ? [{ leadId: estimate.leadId }] : []),
          ...(estimate.customerId ? [{ customerId: estimate.customerId }] : []),
        ],
      },
    ],
  };
  const cancelData: Prisma.FollowUpUpdateManyMutationInput = {
    status: "CANCELLED",
    approvedAt: null,
    stoppedReason: "JOB_COMPLETED",
  };

  const now = new Date();
  // Cancel follow-ups and claim completion in ONE transaction (same race
  // reasoning as accept/decline): a running tick's atomic claim re-reads
  // each row after waiting on this transaction's row locks, so a cancelled
  // draft can no longer be delivered. A send already claimed by the tick
  // before this transaction commits was dispatched before completion landed.
  const [, claimed] = await db.$transaction([
    db.followUp.updateMany({ where: cancelWhere, data: cancelData }),
    db.estimate.updateMany({
      where: { id, status: "ACCEPTED", jobCompletedAt: null },
      // The estimate no longer needs a follow-up date once the job is done.
      data: { jobCompletedAt: now, nextFollowUpAt: null },
    }),
  ]);
  // Mop-up: a concurrent tick that read the estimate as still-open just
  // before the commit may have created one more draft after the
  // in-transaction cancel ran; a second identical cancel catches any such
  // stray (the tick's own closed-estimate guard is the third line).
  await db.followUp.updateMany({ where: cancelWhere, data: cancelData });
  if (claimed.count === 0) {
    // The committed cancel above is idempotent: the first completion already
    // stopped the same rows, so repeating it on a double-click changes
    // nothing.
    return NextResponse.json({ error: "Job is already marked completed." }, { status: 409 });
  }

  await db.activityLog.create({
    data: {
      userId: session.user.id,
      kind: "JOB_COMPLETED",
      detail: `Job marked completed for estimate "${estimate.title}". Remaining sales follow-ups were stopped.`,
      estimateId: id,
      leadId: estimate.leadId,
    },
  });

  return NextResponse.json({ ok: true, jobCompletedAt: now });
}
