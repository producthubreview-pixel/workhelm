"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";

type UsageData = {
  count: number;
  plan: string;
  // null = unlimited (PRO). The API cannot send Infinity over JSON.
  limit: number | null;
  subscriptionStatus?: string | null;
} | null;

// Must match the free allowance in the lead-creation rule in
// src/app/api/leads/route.ts: unpaid/locked accounts at or over
// this many leads cannot add new leads.
const FREE_LIMIT = 5;

export function LeadsUsageBanner() {
  const [data, setData] = useState<UsageData>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const load = () => {
      fetch("/api/usage/leads")
        .then((res) => {
          if (!res.ok) throw new Error("Failed");
          return res.json();
        })
        .then((json) => setData(json))
        .catch(() => setData(null))
        .finally(() => setLoading(false));
    };
    load();
    // The leads page dispatches this after a lead is deleted so the
    // displayed count and the paused state refresh without a reload.
    window.addEventListener("workhelm:leads-changed", load);
    return () => window.removeEventListener("workhelm:leads-changed", load);
  }, []);

  // Don't show anything while loading
  if (loading || !data) return null;

  const { count, limit, subscriptionStatus } = data;
  const isLocked = subscriptionStatus === "locked";
  const isCanceled = subscriptionStatus === "canceled";
  const isPastDue = subscriptionStatus === "past_due";
  const isUnpaid = subscriptionStatus === "unpaid";
  const isPaidPlan = data.plan === "STARTER" || data.plan === "PRO";
  const isUnlimited = limit === null;
  const pct = isUnlimited ? 0 : Math.min((count / limit) * 100, 100);
  const isNearLimit = !isUnlimited && count >= Math.max(limit - 1, Math.floor(limit * 0.9));
  const isAtLimit = !isUnlimited && count >= limit;
  // Paid account whose access has really ended (unpaid or locked) and
  // who is at or over the free allowance: the API already refuses new
  // leads in this state, so the UI says that instead of showing plan usage.
  const isAddingPaused =
    isPaidPlan && (isUnpaid || isLocked) && count >= FREE_LIMIT;

  // Determine color scheme
  let barColor = "bg-blue-500";
  let textColor = "text-blue-700";
  let bgColor = "bg-blue-50";
  let borderColor = "border-blue-200";
  let icon = <TrendingUp className="h-5 w-5 text-blue-500" />;

  if (isAddingPaused || isAtLimit) {
    barColor = "bg-red-500";
    textColor = "text-red-700";
    bgColor = "bg-red-50";
    borderColor = "border-red-300";
    icon = <AlertTriangle className="h-5 w-5 text-red-500" />;
  } else if (isNearLimit) {
    barColor = "bg-amber-500";
    textColor = "text-amber-700";
    bgColor = "bg-amber-50";
    borderColor = "border-amber-300";
    icon = <AlertTriangle className="h-5 w-5 text-amber-500" />;
  }

  return (
    <>
      {isPaidPlan && isPastDue && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 mb-4" data-testid="past-due-warning">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-amber-500 shrink-0" />
              <div>
                <p className="font-semibold text-sm text-amber-700">Your last payment did not go through.</p>
                <p className="text-xs text-amber-600 mt-1">Update your payment method in the Billing Portal to avoid losing access.</p>
              </div>
            </div>
            <Link href="/app/settings?tab=subscription">
              <Button variant="outline" size="sm" className="gap-1 flex-shrink-0 border-amber-400 text-amber-700">
                Update payment <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
          </div>
        </div>
      )}

      {/* Unpaid: subscription has ended, not just behind on payment */}
      {isPaidPlan && isUnpaid && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-4 mb-4" data-testid="unpaid-warning">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500 shrink-0" />
              <div>
                <p className="font-semibold text-sm text-red-700">Your last payment did not go through and your subscription has ended.</p>
                <p className="text-xs text-red-600 mt-1">
                  {isAddingPaused
                    ? `Adding new leads is paused because you have reached the free allowance of ${FREE_LIMIT} leads. Update your payment method in the Billing Portal, or choose a plan to reactivate.`
                    : "Update your payment method in the Billing Portal. If your subscription has ended, choose a plan on the Settings page to restore full access."}
                </p>
              </div>
            </div>
            <Link href="/app/settings?tab=subscription">
              <Button variant="outline" size="sm" className="gap-1 flex-shrink-0 border-red-400 text-red-700">
                Update payment <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
          </div>
        </div>
      )}

      {/* Locked or canceled subscription warning */}
      {isPaidPlan && (isLocked || isCanceled) && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-4 mb-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500 shrink-0" />
              <div>
                <p className="font-semibold text-sm text-red-700">
                  {isLocked
                    ? "Your subscription has ended and your account is locked."
                    : "Your subscription is canceled - access ends at period end."}
                </p>
                <p className="text-xs text-red-600 mt-1">
                  {isLocked
                    ? `You have ${count} leads, at or above the free allowance of 5. Your leads stay saved, but adding new leads is paused until you reactivate your subscription.`
                    : "Reactivate in the Stripe Billing Portal to keep full access."}
                </p>
              </div>
            </div>
            <Link href="/app/settings?tab=subscription">
              <Button
                variant="default"
                size="sm"
                className="gap-1 flex-shrink-0 bg-red-600 hover:bg-red-700 text-white"
              >
                {isLocked ? "Reactivate" : "Manage"} <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
          </div>
        </div>
      )}

      {/* Regular usage bar */}
      <div className={`rounded-lg border ${borderColor} ${bgColor} p-4 mb-6`}>
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            {icon}
            <p className={`font-semibold text-sm ${textColor}`}>
              {isAddingPaused
                ? "Adding new leads is paused"
                : isUnlimited
                  ? `${count} lead${count === 1 ? "" : "s"}`
                  : isAtLimit
                    ? "Limit reached. Upgrade to add more leads."
                    : isNearLimit
                      ? `${limit - count} lead${limit - count === 1 ? "" : "s"} remaining`
                      : `${count} of ${limit} leads used`}
            </p>
          </div>

          {/* Progress bar - only for limited plans, hidden while paused */}
          {!isUnlimited && !isAddingPaused && (
            <>
              <div className="w-full bg-gray-200 rounded-full h-2.5 mt-2">
                <div
                  className={`h-2.5 rounded-full transition-all duration-500 ${barColor}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <p className="text-xs text-gray-500 mt-1">
                {count} of {limit} leads used ({Math.round(pct)}%)
              </p>
            </>
          )}

          {isAddingPaused && (
            <p className="text-xs text-red-600 mt-1">
              You have {count} lead{count === 1 ? "" : "s"} (free allowance: {FREE_LIMIT}). Your leads stay saved. Reactivate your subscription to add more.
            </p>
          )}

          {isUnlimited && !isAddingPaused && (
            <p className="text-xs text-gray-500 mt-1">Unlimited leads on your plan</p>
          )}
        </div>

        {isAddingPaused ? (
          <Link href="/app/settings?tab=subscription">
            <Button
              variant="default"
              size="sm"
              className="gap-1 flex-shrink-0 bg-red-600 hover:bg-red-700 text-white"
            >
              Reactivate <ArrowRight className="h-4 w-4" />
            </Button>
          </Link>
        ) : (
          !isUnlimited && (
            <Link href="/app/settings?tab=subscription">
              <Button
                variant={isAtLimit ? "default" : "outline"}
                size="sm"
                className={`gap-1 flex-shrink-0 ${
                  isAtLimit
                    ? "bg-red-600 hover:bg-red-700 text-white"
                    : isNearLimit
                      ? "border-amber-400 text-amber-700 hover:bg-amber-100"
                      : ""
                }`}
              >
                Upgrade <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
          )
        )}
      </div>
    </div>
    </>
  );
}
