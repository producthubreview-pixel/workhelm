import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { sendTemplateEmail } from "@/lib/email";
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
  if (estimate.status !== "DRAFT") {
    return NextResponse.json(
      { error: "Only draft estimates can be marked as sent" },
      { status: 400 }
    );
  }
  // Set nextFollowUpAt to 3 days from now as default
  const threeDaysFromNow = new Date();
  threeDaysFromNow.setDate(threeDaysFromNow.getDate() + 3);
  const updated = await db.estimate.update({
    where: { id },
    data: {
      status: "SENT",
      nextFollowUpAt: threeDaysFromNow,
      followUpAnchorAt: new Date(),
    },
    include: {
      customer: { select: { id: true, name: true, phone: true, email: true, lead: { select: { id: true } } } },
      lead: { select: { id: true, firstName: true, lastName: true, email: true } },
      user: { select: { businessName: true, email: true } },
    },
  });
  // Sending an estimate should have exactly one automatic follow-up. Reuse an
  // existing follow-up (including one created by the estimate creation flow)
  // rather than creating duplicates on retries.
  const existingFollowUp = await db.followUp.findFirst({
    where: { estimateId: id, userId: session.user.id },
  });
  if (!existingFollowUp) {
    await db.followUp.create({
      data: {
        userId: session.user.id,
        estimateId: id,
        customerId: updated.customerId,
        leadId: updated.leadId,
        title: "Estimate follow-up",
        dueAt: threeDaysFromNow,
        templateCategory: "FOLLOW_UP",
        status: "OPEN",
      },
    });
  }
  // Keep the linked lead's pipeline stage in sync with the estimate lifecycle.
  // The lead is either the estimate's direct link (leadId) or the customer's
  // originating lead.
  const linkedLeadId = updated.customer?.lead?.id ?? updated.leadId;
  if (linkedLeadId) {
    await db.lead.update({ where: { id: linkedLeadId }, data: { status: "ESTIMATE_SENT" } });
    // Lead-to-estimate transition: the lead follow-up sequence stops here so
    // the two sequences never overlap. Pending lead drafts are cancelled and
    // audit-logged; the estimate sequence takes over from the send anchor.
    const pendingLeadDrafts = (
      await db.followUp.findMany({
        where: {
          userId: session.user.id,
          leadId: linkedLeadId,
          status: "OPEN",
          id: { startsWith: "draftfu_lead_" },
        },
        select: { id: true, title: true, notes: true },
      })
    ).filter((f) => /_s\d+$/.test(f.id)); // sequenced lead drafts only
    for (const fu of pendingLeadDrafts) {
      const claimed = await db.followUp.updateMany({
        where: { id: fu.id, userId: session.user.id, status: "OPEN", OR: [{ deliveryOutcome: null }, { deliveryOutcome: { not: "HANDED_OFF" } }] },
        data: {
          status: "CANCELLED",
          approvedAt: null,
          notes: `${fu.notes ?? ""}\n\n[CANCELLED - estimate sent; lead moved to the estimate sequence]`,
        },
      });
      if (claimed.count === 0) continue;
      await db.activityLog.create({
        data: {
          userId: session.user.id,
          kind: "AUTOMATION_PAUSED",
          detail: `Cancelled lead draft "${fu.title}" - the estimate was sent, so the estimate follow-up sequence takes over.`,
          followUpId: fu.id,
          estimateId: id,
          leadId: linkedLeadId,
        },
      });
    }
  }
  const recipientEmail = updated.customer?.email ?? updated.lead?.email;
  const recipientName =
    updated.customer?.name ??
    ([updated.lead?.firstName, updated.lead?.lastName].filter(Boolean).join(" ") ||
      "there");
  if (recipientEmail) {
    try {
      const amount =
        updated.amount == null ? "to be confirmed" : `${updated.amount.toFixed(2)}`;
      await sendTemplateEmail(
        "ESTIMATE_SENT",
        recipientEmail,
        recipientName,
        {
          "{{business}}": updated.user.businessName || "our team",
          "{{service}}": updated.title,
          "{{estimate_amount}}": amount,
          "{{expires}}": updated.expiresAt
            ? updated.expiresAt.toLocaleDateString()
            : "the stated expiration date",
        },
        session.user.id,
        updated.user.email ?? undefined
      );
    } catch (error) {
      console.error("Failed to send estimate email:", error);
    }
  }
  return NextResponse.json(updated);
}
