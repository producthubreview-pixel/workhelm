import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { ownsLinkedRecords } from "@/lib/ownership";
import { db } from "@/lib/db";
import { followUpFormSchema } from "@/lib/followup-schema";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const followUp = await db.followUp.findUnique({
    where: { id },
    include: {
      lead: { select: { id: true, firstName: true, lastName: true } },
      customer: { select: { id: true, name: true } },
      estimate: { select: { id: true, title: true } },
    },
  });
  if (!followUp || followUp.userId !== session.user.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(followUp);
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const followUp = await db.followUp.findUnique({ where: { id } });
  if (!followUp || followUp.userId !== session.user.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const body = await req.json();
  const parsed = followUpFormSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  if (!(await ownsLinkedRecords(session.user.id, parsed.data))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  // Approval safety: an approval covers exactly the content and recipient it
  // was given on. If the message content (notes) or recipient associations
  // change in this save without an explicit approved flag, any existing
  // approval is cleared so old approval cannot silently cover new words or a
  // new audience. approved=true re-approves the just-saved content explicitly;
  // approved=false clears. Approval never triggers sending; nothing sends.
  // Association fields are update-only-when-present: a request that omits
  // leadId/customerId/estimateId leaves the existing links untouched (the
  // draft dialogs send content edits without re-sending associations).
  // Content is update-only-when-present too: a request that omits notes
  // leaves the existing message untouched (an approval flow that only sends
  // title/dueAt/approved must not erase the words being approved). Sending
  // notes explicitly (including "") still updates or clears it.
  const hasNotes = "notes" in body;
  const newNotes = hasNotes ? parsed.data.notes || null : followUp.notes;
  const hasLead = "leadId" in body;
  const hasCustomer = "customerId" in body;
  const hasEstimate = "estimateId" in body;
  const newLeadId = hasLead ? parsed.data.leadId || null : followUp.leadId;
  const newCustomerId = hasCustomer
    ? parsed.data.customerId || null
    : followUp.customerId;
  const newEstimateId = hasEstimate
    ? parsed.data.estimateId || null
    : followUp.estimateId;
  const contentOrRecipientChanged =
    newNotes !== (followUp.notes || null) ||
    newLeadId !== followUp.leadId ||
    newCustomerId !== followUp.customerId ||
    newEstimateId !== followUp.estimateId;
  let approvedAt: Date | null | undefined = undefined;
  if (typeof body.approved === "boolean") {
    approvedAt = body.approved ? new Date() : null;
  } else if (contentOrRecipientChanged && followUp.approvedAt) {
    approvedAt = null;
  }
  const updated = await db.followUp.update({
    where: { id },
    data: {
      title: parsed.data.title,
      dueAt: new Date(parsed.data.dueAt),
      leadId: newLeadId,
      customerId: newCustomerId,
      estimateId: newEstimateId,
      ...(hasNotes ? { notes: newNotes } : {}),
      ...(approvedAt !== undefined ? { approvedAt } : {}),
    },
    include: {
      lead: { select: { id: true, firstName: true, lastName: true } },
      customer: { select: { id: true, name: true } },
      estimate: { select: { id: true, title: true } },
    },
  });
  return NextResponse.json(updated);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const followUp = await db.followUp.findUnique({ where: { id } });
  if (!followUp || followUp.userId !== session.user.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  await db.followUp.delete({ where: { id } });
  return NextResponse.json({ success: true });
}
