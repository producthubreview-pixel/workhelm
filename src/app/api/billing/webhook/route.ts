import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { stripe, isStripeConfigured } from "@/lib/stripe";
import Stripe from "stripe";

// Subscription states in which a subscription is still the customer's live one.
const LIVE_STATUSES = ["active", "trialing", "past_due", "unpaid"];

// Both price ids must be configured and distinct, or no plan can be trusted.
function priceConfig(): { starter: string; pro: string } | null {
  const starter = process.env.STRIPE_STARTER_PRICE_ID;
  const pro = process.env.STRIPE_PRO_PRICE_ID;
  if (!starter || !pro || starter === pro) return null;
  return { starter, pro };
}

// Plan comes ONLY from the subscription's real price. Unknown, missing or
// multi-item configurations return null and never grant any plan.
function planOf(sub: Stripe.Subscription): "STARTER" | "PRO" | null {
  const cfg = priceConfig();
  const items = sub.items?.data ?? [];
  if (!cfg || items.length !== 1) return null;
  const id = items[0]?.price?.id;
  if (id === cfg.pro) return "PRO";
  if (id === cfg.starter) return "STARTER";
  return null;
}

function idOf(x: unknown): string | null {
  if (typeof x === "string") return x;
  const id = (x as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : null;
}

// The Stripe customer on the subscription must be the customer stored on the
// WorkHelm account. Metadata alone is never trusted.
function sameCustomer(user: { stripeCustomerId: string | null }, sub: { customer?: unknown }) {
  const c = idOf(sub.customer);
  return !!user.stripeCustomerId && !!c && user.stripeCustomerId === c;
}

// One handler at a time per Stripe CUSTOMER (= per account), so events for
// different subscriptions of the same account (replacements, delayed
// deletions) are also serialized. Postgres advisory lock held for the
// transaction: a later event reads Stripe AFTER the earlier one has written.
// billing/sync and checkout use the same key.
async function withCustomerLock<T>(customerId: string, fn: (tx: any) => Promise<T>): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bill:" + customerId}))`;
      return fn(tx);
    },
    { timeout: 20000, maxWait: 10000 }
  );
}

export async function POST(req: NextRequest) {
  if (!isStripeConfigured() || !stripe) {
    return NextResponse.json(
      { error: "Stripe is not configured" },
      { status: 503 }
    );
  }

  const body = await req.text();
  const sig = req.headers.get("stripe-signature") || "";

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET!
    );
  } catch (err: any) {
    console.error("Webhook signature verification failed:", err.message);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  if (!priceConfig()) {
    console.error("Billing price ids are missing or not distinct; refusing to process (Stripe will retry)");
    return NextResponse.json({ error: "Billing not configured" }, { status: 500 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
        break;
      case "customer.subscription.updated":
        await handleSubscriptionUpdated(event.data.object as Stripe.Subscription);
        break;
      case "invoice.payment_failed":
        await handlePaymentFailed(event.data.object as Stripe.Invoice);
        break;
        case "customer.subscription.deleted":
        await handleSubscriptionEnded(event.data.object as Stripe.Subscription);
        break;
      default:
        console.log(`Unhandled event type: ${event.type}`);
    }
  } catch (err: any) {
    console.error("Webhook handler error:", err?.type || err?.name || "error");
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  const userId = session.metadata?.userId;
  const subscriptionId = idOf(session.subscription);
  const customerId = idOf(session.customer);
  if (!userId || !subscriptionId || !customerId) {
    console.error("Checkout session missing userId, subscription or customer; ignored");
    return;
  }

  await withCustomerLock(customerId, async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, stripeCustomerId: true, stripeSubscriptionId: true },
    });
    // Account must exist and its Stripe customer must be the one that paid.
    if (!user || user.stripeCustomerId !== customerId) {
      console.error("Checkout customer does not match the account; ignored");
      return;
    }
    const subscription = await stripe!.subscriptions.retrieve(subscriptionId);
    if (idOf(subscription.customer) !== customerId) {
      console.error("Subscription customer mismatch; ignored");
      return;
    }
    // A delayed event for a subscription that already ended must not apply.
    if (!LIVE_STATUSES.includes(subscription.status)) {
      console.error("Checkout subscription is not live; ignored");
      return;
    }
    const plan = planOf(subscription);
    if (!plan) {
      console.error("Subscription has an unknown or unsupported price; no plan granted");
      return;
    }
    // Never replace a different subscription that is still live.
    if (user.stripeSubscriptionId && user.stripeSubscriptionId !== subscriptionId) {
      const current = await stripe!.subscriptions.retrieve(user.stripeSubscriptionId);
      if (LIVE_STATUSES.includes(current.status)) {
        console.error("DUPLICATE LIVE SUBSCRIPTION for one account; second one not applied, needs manual review");
        return;
      }
    }
    await tx.user.update({
      where: { id: userId },
      data: {
        plan,
        stripeSubscriptionId: subscriptionId,
        subscriptionStatus: subscription.status,
        trialEndsAt: subscription.trial_end
          ? new Date(subscription.trial_end * 1000)
          : null,
      },
    });
    console.log(`Subscription created for user ${userId}: ${plan} (${subscription.status})`);
  });
}

async function handleSubscriptionUpdated(eventSubscription: Stripe.Subscription) {
  const subscriptionId = eventSubscription.id;
  if (!subscriptionId) {
    console.error("Subscription event without id; ignored");
    return;
  }
  const eventCustomer = idOf(eventSubscription.customer);
  if (!eventCustomer) {
    console.error("Subscription event without customer; ignored");
    return;
  }
  await withCustomerLock(eventCustomer, async (tx) => {
    // Only the account that currently owns this subscription may change.
    const user = await tx.user.findFirst({
      where: { stripeSubscriptionId: subscriptionId },
      select: { id: true, stripeCustomerId: true },
    });
    if (!user) {
      console.log("Update for a subscription no account currently owns; ignored");
      return;
    }
    // Act on Stripe's CURRENT view; a lookup failure throws, Stripe retries.
    const subscription = await stripe!.subscriptions.retrieve(subscriptionId);
    if (!sameCustomer(user, subscription)) {
      console.error("Subscription customer does not match the account; ignored");
      return;
    }
    if (subscription.status === "canceled") return; // owned by the deleted handler
    const plan = planOf(subscription);
    if (!plan) {
      console.error("Subscription has an unknown or unsupported price; account unchanged");
      return;
    }
    // User canceled but keeps access until period end
    const isCanceled = subscription.cancel_at_period_end;
    await tx.user.updateMany({
      where: { id: user.id, stripeSubscriptionId: subscriptionId },
      data: {
        plan,
        subscriptionStatus: isCanceled ? "canceled" : subscription.status,
        trialEndsAt: subscription.trial_end
          ? new Date(subscription.trial_end * 1000)
          : null,
      },
    });
    console.log(`Subscription updated for user ${user.id}: ${plan} (${subscription.status})${isCanceled ? " [canceled at period end]" : ""}`);
  });
}

async function handlePaymentFailed(invoice: Stripe.Invoice) {
  // API versions from 2025-03-31 (basil) onward put the subscription at
  // invoice.parent.subscription_details.subscription; older ones at
  // invoice.subscription. Webhook events use the ENDPOINT's API version, so
  // both shapes are read.
  const inv = invoice as any;
  const subscriptionId =
    idOf(inv.parent?.subscription_details?.subscription) ?? idOf(inv.subscription);
  if (!subscriptionId) {
    console.error("No subscription on failed invoice; ignored");
    return;
  }
  const failedCustomer = idOf(inv.customer);
  if (!failedCustomer) {
    console.error("Failed invoice without customer; ignored");
    return;
  }
  await withCustomerLock(failedCustomer, async (tx) => {
    const user = await tx.user.findFirst({
      where: { stripeSubscriptionId: subscriptionId },
      select: { id: true, stripeCustomerId: true },
    });
    if (!user) {
      console.log("Failed invoice for a subscription no account currently owns; ignored");
      return;
    }
    const subscription = await stripe!.subscriptions.retrieve(subscriptionId);
    if (!sameCustomer(user, subscription)) {
      console.error("Subscription customer does not match the account; ignored");
      return;
    }
    if (subscription.status === "canceled") return;
    if (!planOf(subscription)) {
      console.error("Subscription has an unknown or unsupported price; account unchanged");
      return;
    }
    // Same status rule as the update handler (keeps a scheduled cancellation label).
    await tx.user.updateMany({
      where: { id: user.id, stripeSubscriptionId: subscriptionId },
      data: {
        subscriptionStatus: subscription.cancel_at_period_end ? "canceled" : subscription.status,
      },
    });
    console.log(`Payment failed for user ${user.id}: subscription now ${subscription.status}`);
  });
}

async function handleSubscriptionEnded(subscription: Stripe.Subscription) {
  const subscriptionId = subscription.id;
  if (!subscriptionId) {
    console.error("Subscription event without id; ignored");
    return;
  }
  const endedCustomer = idOf(subscription.customer);
  if (!endedCustomer) {
    console.error("Deleted subscription event without customer; ignored");
    return;
  }
  await withCustomerLock(endedCustomer, async (tx) => {
    // Only if this is still the account's current subscription. A delayed
                         // deletion of an old subscription must not touch a replacement.
    const user = await tx.user.findFirst({
      where: { stripeSubscriptionId: subscriptionId },
      select: { id: true, stripeCustomerId: true },
    });
    if (!user) {
      console.log("Deletion for a subscription no account currently owns; ignored");
      return;
    }
    if (!sameCustomer(user, subscription)) {
      console.error("Deleted subscription customer does not match the account; ignored");
      return;
    }

    // Check lead count before downgrading
    const leadCount = await tx.lead.count({ where: { userId: user.id } });

    if (leadCount <= 5) {
      // Safe to downgrade to Free
      await tx.user.updateMany({
        where: { id: user.id, stripeSubscriptionId: subscriptionId },
        data: {
          plan: "FREE",
          subscriptionStatus: null,
          stripeSubscriptionId: null,
          trialEndsAt: null,
        },
      });
      console.log(`Subscription ended for user ${user.id}: downgraded to FREE (${leadCount} leads)`);
    } else {
      // Too many leads: lock account instead of downgrading (no data deleted)
      await tx.user.updateMany({
        where: { id: user.id, stripeSubscriptionId: subscriptionId },
        data: {
          subscriptionStatus: "locked",
          stripeSubscriptionId: null,
        },
      });
      console.log(`Subscription ended for user ${user.id}: locked (${leadCount} leads exceed Free limit)`);
    }
  });
}
