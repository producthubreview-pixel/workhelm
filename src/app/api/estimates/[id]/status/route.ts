import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { z } from "zod";

const estimateStatusSchema = z.object({
  status: z.enum(["ACCEPTED", "DECLINED"]),
  declinedReason: z.string().optional(),
});

export async function PATCH(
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

  const body = await req.json();
  const parsed = estimateStatusSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  // "Sales follow-up" here means the two kinds the system itself creates:
  // sequenced automation drafts ([DRAFT] title) and the auto-created
  // "Estimate follow-up" reminder rows (templateCategory FOLLOW_UP, made by
  // the estimate create/send routes). Owner-authored manual tasks have no
  // templateCategory and keep their custom titles, and review-request drafts
  // exist because of acceptance, so both stay untouched.
  const salesScope: Prisma.FollowUpWhereInput = {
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
  };
  // ACCEPTED stops ALL remaining sales follow-ups for the contact (Dan's
  // requirement); DECLINED stops only this estimate's sequence.
  const contactScope =
    parsed.data.status === "ACCEPTED"
      ? {
          OR: [
            { estimateId: id },
            ...(estimate.leadId ? [{ leadId: estimate.leadId }] : []),
            ...(estimate.customerId ? [{ customerId: estimate.customerId }] : []),
          ],
        }
      : { estimateId: id };
  const cancelWhere: Prisma.FollowUpWhereInput = {
    userId: session.user.id,
    status: "OPEN",
    AND: [salesScope, contactScope],
  };
  const cancelData: Prisma.FollowUpUpdateManyMutationInput = {
    status: "CANCELLED",
    approvedAt: null,
    stoppedReason: parsed.data.status,
  };

  const updateData: Record<string, any> = {
    status: parsed.data.status,
    // The estimate no longer needs a follow-up date once it has a decision.
    nextFollowUpAt: null,
  };
  if (parsed.data.status === "DECLINED") {
    updateData.declinedReason = parsed.data.declinedReason || null;
  }

  // Record the decision and stop the follow-ups in ONE transaction so a
  // running automation tick can never observe a half-applied state: its
  // atomic claim re-reads each row after waiting on this transaction's row
  // locks, so a draft we cancelled can no longer be delivered, and its
  // draft-creation guard reads the committed estimate status. A send already
  // claimed by the tick before this transaction commits is the documented
  // boundary: it was dispatched before the decision landed.
  const [updated] = await db.$transaction([
    db.estimate.update({
      where: { id },
      data: updateData,
      include: {
        customer: { select: { id: true, name: true, phone: true, email: true } },
        lead: { select: { id: true, firstName: true, lastName: true, phone: true, email: true } },
      },
    }),
    db.followUp.updateMany({ where: cancelWhere, data: cancelData }),
  ]);
  // Mop-up: a concurrent tick that read the estimate as still-open just
  // before the commit may have created one more draft after the
  // in-transaction cancel ran. The new status is visible now, so a second
  // identical cancel catches any such stray; the tick's own closed-estimate
  // guard remains as a third line of defense.
  await db.followUp.updateMany({ where: cancelWhere, data: cancelData });

return NextResponse.json(updated);
}
