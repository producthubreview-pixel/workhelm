import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";

// PRO is unlimited. JSON cannot represent Infinity (it serializes to
// null), so null IS the unlimited allowance in the API and both consumers.
const PLAN_LIMITS: Record<string, number | null> = {
  FREE: 5,
  STARTER: 250,
  PRO: null,
};

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const userId = session.user.id;

  const [user, leadCount] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: { plan: true, subscriptionStatus: true },
    }),
    // Count ALL leads, matching the enforcement count in
    // src/app/api/leads/route.ts: plan limits and the unpaid/locked
    // block both count every lead, including WON/LOST. The number shown
    // in the UI must be the number the backend enforces.
    db.lead.count({
      where: { userId },
    }),
  ]);

  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const plan = user.plan;
  // Not "?? 5": null is a real value here (PRO = unlimited), so an unknown
  // plan falls back to the Free allowance without swallowing it.
  const limit = Object.prototype.hasOwnProperty.call(PLAN_LIMITS, plan)
    ? PLAN_LIMITS[plan]
    : 5;

  return NextResponse.json({
    count: leadCount,
    plan,
    limit,
    subscriptionStatus: user.subscriptionStatus,
  });
}
