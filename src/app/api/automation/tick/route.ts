import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { runAutomationTick } from "@/lib/automation";

// POST /api/automation/tick - manual trigger for one automation cycle.
// A real cron binding is platform infrastructure, out of local staging scope.
export async function POST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const result = await runAutomationTick(session.user.id);
  return NextResponse.json(result);
}
