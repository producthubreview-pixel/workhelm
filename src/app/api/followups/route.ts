import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { followUpFormSchema } from "@/lib/followup-schema";
import { ownsLinkedRecords } from "@/lib/ownership";
import { Prisma } from "@prisma/client";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  const { searchParams } = new URL(req.url);
  const status = searchParams.get("status") || "";
  const dueDateStart = searchParams.get("dueDateStart") || "";
  const dueDateEnd = searchParams.get("dueDateEnd") || "";

  const where: Prisma.FollowUpWhereInput = { userId };
  if (status) {
    where.status = status as any;
  }
  if (dueDateStart || dueDateEnd) {
    where.dueAt = {};
    if (dueDateStart) {
      (where.dueAt as any).gte = new Date(dueDateStart);
    }
    if (dueDateEnd) {
      (where.dueAt as any).lte = new Date(dueDateEnd);
    }
  }

  const followUps = await db.followUp.findMany({
    where,
    orderBy: { dueAt: "asc" },
    include: {
      lead: { select: { id: true, firstName: true, lastName: true } },
      customer: { select: { id: true, name: true } },
      estimate: { select: { id: true, title: true } },
    },
  });

  // Latest delivery failure per row (SEND_FAILED / DRAFT_FAILED audit logs
  // carry followUpId), so the list can show a Failed badge without a schema
  // change. Newest log wins.
  const failureLogs = await db.activityLog.findMany({
    where: {
      userId,
      kind: { in: ["SEND_FAILED", "DRAFT_FAILED"] },
      followUpId: { in: followUps.map((f) => f.id) },
    },
    orderBy: { createdAt: "desc" },
    select: { followUpId: true, createdAt: true },
  });
  const lastFailedAt: Record<string, string> = {};
  for (const logRow of failureLogs) {
    if (logRow.followUpId && !lastFailedAt[logRow.followUpId]) {
      lastFailedAt[logRow.followUpId] = logRow.createdAt.toISOString();
    }
  }
  return NextResponse.json(
    followUps.map((f) => ({ ...f, lastFailedAt: lastFailedAt[f.id] ?? null }))
  );
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  const body = await req.json();
  const parsed = followUpFormSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  if (!(await ownsLinkedRecords(userId, parsed.data))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const followUp = await db.followUp.create({
    data: {
      userId,
      title: parsed.data.title,
      dueAt: new Date(parsed.data.dueAt),
      leadId: parsed.data.leadId || null,
      customerId: parsed.data.customerId || null,
      estimateId: parsed.data.estimateId || null,
      notes: parsed.data.notes || null,
      status: "OPEN",
    },
    include: {
      lead: { select: { id: true, firstName: true, lastName: true } },
      customer: { select: { id: true, name: true } },
      estimate: { select: { id: true, title: true } },
    },
  });
  return NextResponse.json(followUp, { status: 201 });
}
