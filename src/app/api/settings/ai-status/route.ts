import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { aiProviderEnabled } from "@/lib/ai";
import { db } from "@/lib/db";

// GET /api/settings/ai-status
// Reports the AI drafting configuration state. No secrets, no provider calls.
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const enabled = aiProviderEnabled();
  const settings = await db.automationSetting.findUnique({
    where: { userId: session.user.id },
    select: { sendingMode: true, simulatedDelivery: true, automationEnabled: true },
  });
  const automatic = settings?.sendingMode === "automatic";
  const paused = settings?.automationEnabled === false;
  const simulated = settings?.simulatedDelivery !== false;
  const draftSource = enabled
    ? "An AI provider is configured for draft composition."
    : "Drafts come from built-in templates (no AI provider configured).";
  const sendBehavior = automatic
    ? paused
      ? " Automatic sending is configured ON, but automation is paused (master switch off), so nothing is running right now."
      : " Automatic sending is ON: due follow-ups send on their own. Every stop rule - replies, opt-outs, won/lost, unsubscribes - still applies."
    : " Automatic sending is off: every draft waits for your review before sending.";
  const deliveryNote = simulated
    ? " Delivery is simulated in this build: approved or automatic sends are logged, but no real message goes out."
    : "";
  return NextResponse.json({
    providerEnabled: enabled,
    mode: enabled ? "provider-configured" : "template-only",
    sendsAutomatically: automatic,
    automationPaused: paused,
    note: draftSource + sendBehavior + deliveryNote,
  });
}
