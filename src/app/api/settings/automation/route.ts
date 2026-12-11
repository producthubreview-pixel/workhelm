import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getAutomationSettings } from "@/lib/automation";

const automationSchema = z.object({
  automationEnabled: z.boolean(),
  simulatedDelivery: z.boolean(),
  // manual: due drafts wait for owner approval (existing behavior).
  // automatic: due drafts deliver (simulated) without the approval step.
  sendingMode: z.enum(["manual", "automatic"]).optional(),
  estimateFollowUpDays: z
    .array(z.number().int().min(1).max(30))
    .min(1)
    .max(10),
  // Empty array = lead sequence off. Same day bounds as estimate steps.
  leadFollowUpDays: z
    .array(z.number().int().min(1).max(30))
    .max(10)
    .optional(),
  businessHoursStart: z.number().int().min(0).max(23).nullable().optional(),
  businessHoursEnd: z.number().int().min(0).max(23).nullable().optional(),
  dailySendCap: z.number().int().min(1).max(500).nullable().optional(),
  preferredChannel: z.enum(["EMAIL", "SMS"]).nullable().optional(),
});

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json(await getAutomationSettings(session.user.id));
}

export async function PUT(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = await req.json().catch(() => null);
  // Check collection size before Zod walks the individual values.
  const boundedArrays = ["estimateFollowUpDays", "leadFollowUpDays"] as const;
  const fieldErrors: Partial<Record<(typeof boundedArrays)[number], string[]>> = {};
  for (const field of boundedArrays) {
    if (Array.isArray(body?.[field]) && body[field].length > 10) {
      fieldErrors[field] = ["Array must contain at most 10 element(s)"];
    }
  }
  if (Object.keys(fieldErrors).length) {
    return NextResponse.json(
      { error: "Validation failed", details: { formErrors: [], fieldErrors } },
      { status: 400 }
    );
  }
  const parsed = automationSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const row = await db.automationSetting.upsert({
    where: { userId: session.user.id },
    create: { userId: session.user.id, ...parsed.data },
    update: parsed.data,
  });
  return NextResponse.json(row);
}
