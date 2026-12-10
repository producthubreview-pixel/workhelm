import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { stripe, isStripeConfigured } from "@/lib/stripe";

// Stripe subscription states that are still the customer's live subscription.
const LIVE_STATUSES = ["active", "trialing", "past_due", "unpaid"];
// Stored account states that trigger a check against Stripe ("canceled" is our
// label for a subscription set to end at period end, still live until then).
const STORED_BLOCKING = ["active", "trialing", "past_due", "unpaid", "canceled"];

export async function POST(req: NextRequest) {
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

  // Malformed or non-object bodies get a controlled 400, not a server error.
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  const { priceId, plan } = body;
  if (
    (priceId !== undefined && typeof priceId !== "string") ||
    (plan !== undefined && typeof plan !== "string")
  ) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Both prices must be configured and distinct.
  const starterPrice = process.env.STRIPE_STARTER_PRICE_ID;
  const proPrice = process.env.STRIPE_PRO_PRICE_ID;
  if (!starterPrice || !proPrice || starterPrice === proPrice) {
    console.error("Billing price ids are missing or not distinct");
    return NextResponse.json({ error: "Billing is not configured" }, { status: 503 });
  }
  const priceIds: Record<string, string> = { starter: starterPrice, pro: proPrice };

  // The plan is ALWAYS derived from the price server-side; the request body's
  // plan label and raw priceId are never trusted. An arbitrary priceId, or a
  // plan label that does not match the price, is rejected.
  const allowedPrices = Object.values(priceIds);
  const resolvedPriceId = priceId || (plan ? priceIds[plan] : undefined);
  if (!resolvedPriceId || !allowedPrices.includes(resolvedPriceId)) {
    return NextResponse.json(
      { error: "Invalid plan selected" },
      { status: 400 }
    );
  }
  const derivedPlan = resolvedPriceId === proPrice ? "pro" : "starter";
  if (plan && plan !== derivedPlan) {
    return NextResponse.json(
      { error: "Plan does not match the selected price" },
      { status: 400 }
    );
  }

  try {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        stripeCustomerId: true,
        stripeSubscriptionId: true,
        subscriptionStatus: true,
      },
    });

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // 1) Create the Stripe customer at most once. Per-account advisory lock for
    // simultaneous requests, plus a Stripe idempotency key so that if Stripe
    // created the customer but our database write failed, a retry gets the SAME
    // customer back instead of making a second one.
    let stripeCustomerId = user.stripeCustomerId;
    if (!stripeCustomerId && user.email) {
      stripeCustomerId = await db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"billuser:" + userId}))`;
          const fresh = await tx.user.findUnique({
            where: { id: userId },
            select: { stripeCustomerId: true },
          });
          if (fresh?.stripeCustomerId) return fresh.stripeCustomerId;
          const customer = await stripe!.customers.create(
            { email: user.email!, metadata: { userId } },
            { idempotencyKey: `workhelm-customer-${userId}` }
          );
          await tx.user.update({
            where: { id: userId },
            data: { stripeCustomerId: customer.id },
          });
          return customer.id;
        },
        { timeout: 20000, maxWait: 10000 }
      );
    }

    if (!stripeCustomerId) {
      return NextResponse.json(
        { error: "Cannot create checkout session without email" },
        { status: 400 }
      );
    }
    const customerId: string = stripeCustomerId;

    // 2) Everything from the "already subscribed?" check to creating the
    // session runs under the SAME per-customer lock the webhook and
    // billing/sync use, so two simultaneous checkouts cannot both pass.
    const result = await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bill:" + customerId}))`;
        const fresh = await tx.user.findUnique({
          where: { id: userId },
          select: { stripeSubscriptionId: true, subscriptionStatus: true },
        });

        // Stored subscription: only a LIVE one in Stripe blocks a new purchase.
        // A stale stored status (subscription really ended) must not block.
        if (
          fresh?.stripeSubscriptionId &&
          fresh.subscriptionStatus &&
          STORED_BLOCKING.includes(fresh.subscriptionStatus)
        ) {
          let live = false;
          try {
            const current = await stripe!.subscriptions.retrieve(fresh.stripeSubscriptionId);
            live = LIVE_STATUSES.includes(current.status);
          } catch (e: any) {
            if (e?.code !== "resource_missing") throw e; // unknown error: do not guess
          }
          if (live) return { conflict: true as const };
        }

        // Stripe is the authority on this customer's subscriptions. A live one
        // (even if our webhook has not recorded it yet) blocks a second one; any
        // prior subscription means no second free trial.
        const prior = await stripe!.subscriptions.list({
          customer: customerId,
          status: "all",
          limit: 10,
        });
        if (prior.data.some((s: any) => LIVE_STATUSES.includes(s.status))) {
          return { conflict: true as const };
        }
        const trialDays = prior.data.length === 0 ? 14 : undefined;

        // Pending-checkout protection: reuse this customer's open session for
        // the same plan; expire open sessions for a different plan so two
        // completable sessions never exist at once.
        const open = await stripe!.checkout.sessions.list({
          customer: customerId,
          status: "open",
          limit: 10,
        });
        for (const o of open.data) {
          if (o.metadata?.userId === userId && o.metadata?.plan === derivedPlan && o.url) {
            return { url: o.url as string };
          }
        }
        for (const o of open.data) {
          await stripe!.checkout.sessions.expire(o.id);
        }

        const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
        const checkoutSession = await stripe!.checkout.sessions.create({
          customer: customerId,
          mode: "subscription",
          payment_method_types: ["card"],
          line_items: [{ price: resolvedPriceId, quantity: 1 }],
          subscription_data: {
            ...(trialDays ? { trial_period_days: trialDays } : {}),
            metadata: { userId, plan: derivedPlan },
          },
          success_url: `${baseUrl}/app/settings?billing=success&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${baseUrl}/app/settings?billing=cancelled`,
          metadata: { userId, plan: derivedPlan },
        });
        return { url: checkoutSession.url };
      },
      { timeout: 30000, maxWait: 10000 }
    );

    if ("conflict" in result) {
      return NextResponse.json(
        { error: "You already have a subscription. Use Manage billing to change it.", code: "ALREADY_SUBSCRIBED" },
        { status: 409 }
      );
    }
    return NextResponse.json({ url: result.url });
  } catch (err: any) {
    // Log only non-sensitive identifiers; never return Stripe's raw message.
    console.error("Stripe checkout error:", err?.type || err?.name || "error", err?.code || "", err?.statusCode || "");
    return NextResponse.json(
      { error: "Checkout could not be started. Please try again." },
      { status: 500 }
    );
  }
}
