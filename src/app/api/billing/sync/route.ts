import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { stripe, isStripeConfigured } from "@/lib/stripe";

// Same strict plan rule as checkout and the webhook: the plan comes only from
// the subscription's single real price. Unknown, missing or multi-item
// configurations never grant a plan.
function planOf(sub: any): "STARTER" | "PRO" | null {
  const starter = process.env.STRIPE_STARTER_PRICE_ID;
  const pro = process.env.STRIPE_PRO_PRICE_ID;
  if (!starter || !pro || starter === pro) return null;
  const items = sub.items?.data ?? [];
  if (items.length !== 1) return null;
  const id = items[0]?.price?.id;
  if (id === pro) return "PRO";
  if (id === starter) return "STARTER";
  return null;
}

export async function POST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isStripeConfigured() || !stripe) {
    return NextResponse.json(
      { error: "Stripe is not configured" },
      { status: 503 }
    );
  }

  const userId = session.user.id;

  try {
    const first = await db.user.findUnique({
      where: { id: userId },
      select: { stripeCustomerId: true, stripeSubscriptionId: true },
    });
    if (!first?.stripeSubscriptionId || !first.stripeCustomerId) {
      return NextResponse.json(
        { error: "No Stripe subscription found" },
        { status: 404 }
      );
    } 
    
    // Same per-customer lock as the webhook and checkout, so a manual sync can
    // never interleave with (or undo) a webhook for the same account.
    const out = await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bill:" + first.stripeCustomerId}))`;
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { stripeCustomerId: true, stripeSubscriptionId: true, plan: true, subscriptionStatus: true },
        });
        if (!user?.stripeSubscriptionId || user.stripeCustomerId !== first.stripeCustomerId) {
          return { code: 404 as const };
        }
        const subscriptionId = user.stripeSubscriptionId;
        const subscription: any = await stripe!.subscriptions.retrieve(subscriptionId);
        const cust = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
        if (!cust || cust !== user.stripeCustomerId) {
          console.error("Sync: subscription customer does not match the account; unchanged");
          return { code: 409 as const };
        }
        const item = subscription.items?.data?.[0];
        const periodEnd = item?.current_period_end
          ? new Date(item.current_period_end * 1000).toISOString()
          : null;
        // An ended subscription is the deleted-event handler's job; sync only
        // reports it and never rewrites the account from it.
        if (subscription.status === "canceled" || subscription.status === "incomplete_expired") {
          return { code: 200 as const, body: { plan: user.plan, subscriptionStatus: user.subscriptionStatus, canceled: true, currentPeriodEnd: periodEnd } };
        }
        const plan = planOf(subscription);
        if (!plan) {
          console.error("Sync: unknown or unsupported price; account unchanged");
          return { code: 422 as const };
        }
        const isCanceled = !!subscription.cancel_at_period_end;
        const newStatus = isCanceled ? "canceled" : subscription.status;
        await tx.user.updateMany({
          where: { id: userId, stripeSubscriptionId: subscriptionId },
          data: {
            plan,
            subscriptionStatus: newStatus,
            trialEndsAt: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
          },
        });
        return { code: 200 as const, body: { plan, subscriptionStatus: newStatus, canceled: isCanceled, currentPeriodEnd: periodEnd } };
      },
      { timeout: 20000, maxWait: 10000 }
    );

    if (out.code === 404) return NextResponse.json({ error: "No Stripe subscription found" }, { status: 404 });
    if (out.code === 409) return NextResponse.json({ error: "Billing record needs review" }, { status: 409 });
    if (out.code === 422) return NextResponse.json({ error: "Subscription plan not recognized" }, { status: 422 });
    return NextResponse.json(out.body);
  } catch (err: any) {
    console.error("Billing sync error:", err?.type || err?.name || "error");
    return NextResponse.json({ error: "Sync failed. Please try again." }, { status: 500 });
  }
}
