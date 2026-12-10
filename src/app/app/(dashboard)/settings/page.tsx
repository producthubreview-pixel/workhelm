"use client";

import { useEffect, useState, useCallback } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  profileSchema,
  type ProfileFormValues,
  passwordSchema,
  type PasswordFormValues,
  BUSINESS_CATEGORIES,
  TIMEZONES,
} from "@/lib/settings-schema";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/use-toast";
import { useSearchParams } from "next/navigation";
import {
  Settings,
  Lock,
  CreditCard,
  Building2,
  Check,
  Loader2,
  ExternalLink,
  AlertTriangle,
  FileText,
  RefreshCw,
  Mail,
  Copy,
} from "lucide-react";

type BillingStatus = {
  plan: string;
  subscriptionStatus: string;
  trialEndsAt: string | null;
  trialRemaining: number | null;
  hasPaymentMethod: boolean;
  stripeConfigured: boolean;
  email: string;
};

type BillingHistoryItem = {
  id: string;
  date: string;
  amount: number;
  currency: string;
  status: string;
  invoicePdf: string | null;
  periodStart: string | null;
  periodEnd: string | null;
};

export default function SettingsPage() {
  const searchParams = useSearchParams();
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState(searchParams.get("tab") || "profile");
  const [profileLoading, setProfileLoading] = useState(false);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [portalLoading, setPortalLoading] = useState(false);
  const [billingStatus, setBillingStatus] = useState<BillingStatus | null>(null);
  const [billingHistory, setBillingHistory] = useState<BillingHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [leadCount, setLeadCount] = useState(0);
  const [forwardingAddress, setForwardingAddress] = useState<string | null>(null);
  const [forwardingLoading, setForwardingLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  // Profile form
  const profileForm = useForm<ProfileFormValues>({
    resolver: zodResolver(profileSchema),
    defaultValues: {
      name: "",
      businessName: "",
      phone: "",
      logoUrl: "",
      address: "",
      businessCategory: "",
      timezone: "America/Chicago",
    },
  });

  // Password form
  const passwordForm = useForm<PasswordFormValues>({
    resolver: zodResolver(passwordSchema),
    defaultValues: {
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    },
  });

  // Fetch user data and billing status
  const fetchData = useCallback(async () => {
    try {
      // Fetch billing status
      const statusRes = await fetch("/api/billing/status");
      if (statusRes.ok) {
        const data = await statusRes.json();
        setBillingStatus(data);

        // Pre-fill profile form
        const profileRes = await fetch("/api/settings/profile");
        if (profileRes.ok) {
          const profile = await profileRes.json();
          profileForm.reset({
            name: profile.name || "",
            businessName: profile.businessName || "",
            phone: profile.phone || "",
            logoUrl: profile.image || "",
            address: profile.address || "",
            businessCategory: profile.businessCategory || "",
            timezone: profile.timezone || "America/Chicago",
          });
        }
      }

      // Fetch lead count
      const leadsRes = await fetch("/api/leads?limit=1");
      if (leadsRes.ok) {
        const leads = await leadsRes.json();
        setLeadCount(leads.length);
      }

      // Fetch lead forwarding address (null when not generated yet)
      const forwardingRes = await fetch("/api/user/forwarding");
      if (forwardingRes.ok) {
        const forwarding = await forwardingRes.json();
        setForwardingAddress(forwarding.forwardingAddress || null);
      }
    } catch (err) {
      console.error("Failed to load settings:", err);
    }
  }, [profileForm]);

  // Fetch billing status
  const fetchBillingStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/billing/status");
      if (res.ok) {
        const data = await res.json();
        setBillingStatus(data);
      }
    } catch (err) {
      console.error("Failed to refresh billing status:", err);
    }
  }, []);

  // Fetch billing history
  const fetchHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const res = await fetch("/api/billing/history");
      if (res.ok) {
        const data = await res.json();
        setBillingHistory(data.invoices || []);
      }
    } catch (err) {
      console.error("Failed to load billing history:", err);
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
    fetchHistory();
  }, [fetchData, fetchHistory]);

  // A checkout redirect without a matching verified session cannot show success.
  const billingResult = searchParams.get("billing");
  const checkoutSessionId = searchParams.get("session_id");
  useEffect(() => {
    // Wait for the Toaster to subscribe after the first render. Clean up the
    // timer on navigation and React's development effect replay.
    if (billingResult === "cancelled") {
      const timer = window.setTimeout(() => toast({ title: "Checkout cancelled", description: "You can subscribe anytime.", variant: "destructive" }), 0);
      return () => window.clearTimeout(timer);
    }
    if (billingResult !== "success") return;

    const showUnconfirmed = () => toast({
      title: "Subscription not confirmed yet",
      description: "Use Sync on the Billing tab to refresh your status.",
    });
    if (!checkoutSessionId) {
      const timer = window.setTimeout(showUnconfirmed, 0);
      return () => window.clearTimeout(timer);
    }

    let cancelled = false;
    const controller = new AbortController();
    const poll = async () => {
      for (let attempt = 0; attempt < 15 && !cancelled; attempt += 1) {
        try {
          const query = new URLSearchParams({ checkout_session_id: checkoutSessionId });
          const res = await fetch(`/api/billing/sync?${query}`, { method: "POST", signal: controller.signal });
          const result = res.ok ? await res.json() : null;
          if (cancelled) return;
          if (result?.confirmed === true) {
            toast(result.trialing
              ? { title: "Trial started!", description: "Your subscription is confirmed." }
              : { title: "Subscription activated!", description: "Your subscription is confirmed." });
            void fetchData();
            return;
          }
          if (res.status === 401) break;
        } catch {
          if (cancelled) return;
        }
        if (attempt < 14) await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      if (!cancelled) showUnconfirmed();
    };
    void poll();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [billingResult, checkoutSessionId, toast, fetchData]);

  // Save profile
  const onProfileSubmit = async (values: ProfileFormValues) => {
    setProfileLoading(true);
    try {
      const res = await fetch("/api/settings/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      if (res.ok) {
        toast({ title: "Profile saved", description: "Your settings have been updated." });
      } else {
        const err = await res.json();
        toast({ title: "Failed to save", description: err.error || "Something went wrong.", variant: "destructive" });
      }
    } catch {
      toast({ title: "Error", description: "Failed to save profile.", variant: "destructive" });
    } finally {
      setProfileLoading(false);
    }
  };

  // Change password
  const onPasswordSubmit = async (values: PasswordFormValues) => {
    setPasswordLoading(true);
    try {
      const res = await fetch("/api/settings/password", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      if (res.ok) {
        toast({ title: "Password changed", description: "Your password has been updated successfully." });
        passwordForm.reset();
      } else {
        const err = await res.json();
        toast({ title: "Failed", description: err.error || "Could not change password.", variant: "destructive" });
      }
    } catch {
      toast({ title: "Error", description: "Failed to change password.", variant: "destructive" });
    } finally {
      setPasswordLoading(false);
    }
  };

  // Start checkout
  const handleCheckout = async (plan: string) => {
    setCheckoutLoading(true);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan }),
      });
      const text = await res.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(text.slice(0, 200) || `HTTP ${res.status}`);
      }
      if (data.url) {
        window.location.href = data.url;
      } else {
        toast({ title: "Error", description: data.error || "Could not start checkout.", variant: "destructive" });
      }
    } catch (e: any) {
      toast({ title: "Error", description: e?.message || "Failed to start checkout.", variant: "destructive" });
    } finally {
      setCheckoutLoading(false);
    }
  };

  // Open customer portal
  const handlePortal = async () => {
    setPortalLoading(true);
    try {
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      } else {
        toast({ title: "Error", description: data.error || "Could not open billing portal.", variant: "destructive" });
      }
    } catch {
      toast({ title: "Error", description: "Failed to open billing portal.", variant: "destructive" });
    } finally {
      setPortalLoading(false);
    }
  };

  // Sync subscription status from Stripe
  const [syncLoading, setSyncLoading] = useState(false);
  const handleSync = async () => {
    setSyncLoading(true);
    try {
      const res = await fetch("/api/billing/sync", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        toast({ title: "Synced", description: `Status: ${data.subscriptionStatus}, Plan: ${data.plan}` });
        // Refresh billing status
        fetchBillingStatus();
      } else {
        toast({ title: "Sync failed", description: data.error, variant: "destructive" });
      }
    } catch {
      toast({ title: "Error", description: "Failed to sync with Stripe.", variant: "destructive" });
    } finally {
      setSyncLoading(false);
    }
  };

  const isTrialing = billingStatus?.subscriptionStatus === "trialing";
  const isSubscribed = billingStatus?.subscriptionStatus === "active";
  const isCanceled = billingStatus?.subscriptionStatus === "canceled";
  // Stored states in which the stored plan is still the live subscription: only
  // then is its button "Current Plan" and disabled. "locked" and "unpaid" are
  // recovery states - the buttons stay clickable so the customer can reactivate
  // their previous plan or pick another (the checkout route still blocks a real
  // duplicate by checking the subscription live in Stripe).
  const PLAN_CURRENT_STATUSES = ["active", "trialing", "past_due", "canceled"];
  const isPlanCurrent = (plan: string) =>
    billingStatus?.plan === plan &&
    !!billingStatus?.subscriptionStatus &&
    PLAN_CURRENT_STATUSES.includes(billingStatus.subscriptionStatus);
  const isStripeReady = billingStatus?.stripeConfigured;
  const isNearLimit = billingStatus?.plan === "STARTER" && leadCount >= 225;
  const isNearFreeLimit = billingStatus?.plan === "FREE" && leadCount >= 4;

  // Generate (or fetch) the lead forwarding address
  const handleGenerateForwarding = async () => {
    setForwardingLoading(true);
    try {
      const res = await fetch("/api/user/forwarding", { method: "POST" });
      const data = await res.json();
      if (res.ok && data.forwardingAddress) {
        setForwardingAddress(data.forwardingAddress);
        toast({ title: "Forwarding address created", description: "Forward lead emails here to turn them into leads." });
      } else {
        toast({ title: "Failed", description: data.error || "Could not create forwarding address.", variant: "destructive" });
      }
    } catch {
      toast({ title: "Error", description: "Failed to create forwarding address.", variant: "destructive" });
    } finally {
      setForwardingLoading(false);
    }
  };

  // Copy the forwarding address to the clipboard
  const handleCopyForwarding = async () => {
    if (!forwardingAddress) return;
    try {
      await navigator.clipboard.writeText(forwardingAddress);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      toast({ title: "Copied", description: "Forwarding address copied to clipboard." });
    } catch {
      toast({ title: "Error", description: "Could not copy to clipboard.", variant: "destructive" });
    }
  };

  // Format date
  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return "N/A";
    return new Date(dateStr).toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900 mb-6">Settings</h1>

      {/* Plan limit banner */}
      {isNearLimit && (
        <div className="mb-6 bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-amber-600 mt-0.5 shrink-0" />
          <div className="flex-1">
            <p className="text-sm font-medium text-amber-800">
              You&apos;re approaching your Starter plan limit ({leadCount}/250 leads).
            </p>
            <p className="text-sm text-amber-700 mt-1">
              Upgrade to Pro for unlimited leads and more features.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="mt-2 border-amber-300 text-amber-700 hover:bg-amber-100"
              onClick={() => setActiveTab("subscription")}
            >
              View Plans
            </Button>
          </div>
        </div>
      )}

      {/* Free plan limit banner */}
      {isNearFreeLimit && (
        <div className="mb-6 bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-amber-600 mt-0.5 shrink-0" />
          <div className="flex-1">
            <p className="text-sm font-medium text-amber-800">
              You&apos;re approaching your Free plan limit ({leadCount}/5 leads).
            </p>
            <p className="text-sm text-amber-700 mt-1">
              Upgrade to Starter or Pro for more leads and full features.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="mt-2 border-amber-300 text-amber-700 hover:bg-amber-100"
              onClick={() => setActiveTab("subscription")}
            >
              View Plans
            </Button>
          </div>
        </div>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
        <TabsList className="w-full max-w-2xl grid h-auto grid-cols-2 gap-1 sm:grid-cols-5 mb-8">
          <TabsTrigger value="profile" className="flex items-center gap-2">
            <Settings className="h-4 w-4" /> Profile
          </TabsTrigger>
          <TabsTrigger value="password" className="flex items-center gap-2">
            <Lock className="h-4 w-4" /> Password
          </TabsTrigger>
          <TabsTrigger value="subscription" className="flex items-center gap-2">
            <CreditCard className="h-4 w-4" /> Billing
          </TabsTrigger>
          <TabsTrigger value="automation">Follow-ups</TabsTrigger>
          <TabsTrigger value="forwarding" className="flex items-center gap-2">
            <Mail className="h-4 w-4" /> Forwarding
          </TabsTrigger>
        </TabsList>

        {/* Profile Tab */}
        <TabsContent value="profile">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Building2 className="h-5 w-5" /> Business Profile
              </CardTitle>
              <CardDescription>Update your business information</CardDescription>
            </CardHeader>
            <CardContent>
              <Form {...profileForm}>
                <form onSubmit={profileForm.handleSubmit(onProfileSubmit)} className="space-y-6">
                  <div className="grid md:grid-cols-2 gap-4">
                    <FormField
                      control={profileForm.control}
                      name="name"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Your Name *</FormLabel>
                          <FormControl>
                            <Input placeholder="John Doe" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={profileForm.control}
                      name="businessName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Business Name *</FormLabel>
                          <FormControl>
                            <Input placeholder="ABC Services" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>

                  <div className="grid md:grid-cols-2 gap-4">
                    <FormField
                      control={profileForm.control}
                      name="phone"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Phone *</FormLabel>
                          <FormControl>
                            <Input placeholder="(555) 123-4567" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={profileForm.control}
                      name="logoUrl"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Logo URL</FormLabel>
                          <FormControl>
                            <Input placeholder="https://example.com/logo.png" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>

                  <FormField
                    control={profileForm.control}
                    name="address"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Business Address</FormLabel>
                        <FormControl>
                          <Input placeholder="123 Main St, City, State, ZIP" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <div className="grid md:grid-cols-2 gap-4">
                    <FormField
                      control={profileForm.control}
                      name="businessCategory"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Business Category</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl>
                              <SelectTrigger>
                                <SelectValue placeholder="Select category" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              {BUSINESS_CATEGORIES.map((cat) => (
                                <SelectItem key={cat} value={cat}>
                                  {cat}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={profileForm.control}
                      name="timezone"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Time Zone *</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl>
                              <SelectTrigger>
                                <SelectValue placeholder="Select timezone" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              {TIMEZONES.map((tz) => (
                                <SelectItem key={tz} value={tz}>
                                  {tz}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>

                  <div className="flex gap-3 pt-2">
                    <Button type="submit" disabled={profileLoading}>
                      {profileLoading ? (
                        <>
                          <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Saving...
                        </>
                      ) : (
                        "Save Changes"
                      )}
                    </Button>
                  </div>
                </form>
              </Form>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Password Tab */}
        <TabsContent value="password">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Lock className="h-5 w-5" /> Change Password
              </CardTitle>
              <CardDescription>Update your account password</CardDescription>
            </CardHeader>
            <CardContent>
              <Form {...passwordForm}>
                <form onSubmit={passwordForm.handleSubmit(onPasswordSubmit)} className="space-y-6 max-w-md">
                  <FormField
                    control={passwordForm.control}
                    name="currentPassword"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Current Password</FormLabel>
                        <FormControl>
                          <Input type="password" placeholder="••••••••" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={passwordForm.control}
                    name="newPassword"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>New Password</FormLabel>
                        <FormControl>
                          <Input type="password" placeholder="Min 8 characters" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={passwordForm.control}
                    name="confirmPassword"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Confirm New Password</FormLabel>
                        <FormControl>
                          <Input type="password" placeholder="••••••••" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <Button type="submit" disabled={passwordLoading}>
                    {passwordLoading ? (
                      <>
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Changing...
                      </>
                    ) : (
                      "Change Password"
                    )}
                  </Button>
                </form>
              </Form>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Lead Forwarding Tab */}
        <TabsContent value="automation">
          <Card><CardContent className="space-y-6 pt-6"><AiAutomationCard /><AiActivityCard /></CardContent></Card>
        </TabsContent>
        <TabsContent value="forwarding">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Mail className="h-5 w-5" /> Lead Forwarding
              </CardTitle>
              <CardDescription>
                Turn forwarded emails into new leads automatically
              </CardDescription>
            </CardHeader>
            <CardContent>
              {forwardingAddress ? (
                <div className="space-y-4">
                  <div>
                    <p className="text-sm font-medium text-gray-700 mb-2">
                      Your forwarding address
                    </p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2.5 text-sm text-gray-900 font-mono break-all">
                        {forwardingAddress}
                      </code>
                      <Button
                        variant="outline"
                        size="icon"
                        onClick={handleCopyForwarding}
                        title="Copy to clipboard"
                        aria-label="Copy forwarding address"
                      >
                        {copied ? (
                          <Check className="h-4 w-4 text-green-600" />
                        ) : (
                          <Copy className="h-4 w-4" />
                        )}
                      </Button>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="mt-2"
                      onClick={handleCopyForwarding}
                    >
                      {copied ? (
                        <>
                          <Check className="h-4 w-4 mr-1 text-green-600" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-4 w-4 mr-1" /> Copy Address
                        </>
                      )}
                    </Button>
                  </div>

                  <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                    <p className="text-sm text-blue-800">
                      Forward lead emails to this address and they&apos;ll appear
                      as new leads. Works with Gmail auto-forwarding rules.
                    </p>
                  </div>

                  <p className="text-xs text-gray-500">
                    Keep this address private — anyone who has it can create
                    leads in your account.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="bg-gray-50 border rounded-lg p-6 text-center">
                    <Mail className="h-10 w-10 text-gray-400 mx-auto mb-3" />
                    <h3 className="text-lg font-semibold text-gray-700 mb-1">
                      Get your forwarding address
                    </h3>
                    <p className="text-sm text-gray-500 max-w-md mx-auto">
                      Forward lead emails to your personal WorkHelm address and
                      they&apos;ll appear as new leads. Works with Gmail
                      auto-forwarding rules.
                    </p>
                    <Button
                      className="mt-4"
                      onClick={handleGenerateForwarding}
                      disabled={forwardingLoading}
                    >
                      {forwardingLoading ? (
                        <>
                          <Loader2 className="h-4 w-4 mr-2 animate-spin" />{" "}
                          Generating...
                        </>
                      ) : (
                        <>
                          <Mail className="h-4 w-4 mr-2" /> Generate Address
                        </>
                      )}
                    </Button>
                  </div>
                  <p className="text-xs text-gray-500">
                    Your address will be unique to your account — anyone who
                    has it can create leads in your account, so keep it private.
                  </p>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Subscription Tab */}
        <TabsContent value="subscription">
          <div className="space-y-6">
            {/* Current Plan Card */}
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <CreditCard className="h-5 w-5" /> Subscription
                </CardTitle>
                <CardDescription>Manage your plan and billing</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {billingStatus === null ? (
                  <div className="bg-gray-50 border rounded-lg p-6 text-center">
                    <Loader2 className="h-8 w-8 text-gray-400 mx-auto mb-2 animate-spin" />
                    <p className="text-sm text-gray-500">Loading billing status...</p>
                  </div>
                ) : !isStripeReady ? (
                  <div className="bg-gray-50 border rounded-lg p-6 text-center">
                    <CreditCard className="h-10 w-10 text-gray-400 mx-auto mb-3" />
                    <h3 className="text-lg font-semibold text-gray-700 mb-1">Billing Setup in Progress</h3>
                    <p className="text-sm text-gray-500 max-w-md mx-auto">
                      Add your Stripe keys to the environment variables to enable subscriptions.
                      Set <code className="bg-gray-200 px-1 rounded">STRIPE_SECRET_KEY</code>,{" "}
                      <code className="bg-gray-200 px-1 rounded">NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY</code>,
                      and price IDs to activate billing.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Trial banner */}
                    {isTrialing && (
                      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                        <div className="flex items-start gap-3">
                          <div className="h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center shrink-0">
                            <CreditCard className="h-4 w-4 text-blue-600" />
                          </div>
                          <div>
                            <p className="font-semibold text-blue-800">
                              Your 14-day free trial ends on {formatDate(billingStatus?.trialEndsAt || null)}.
                            </p>
                            <p className="text-sm text-blue-600 mt-1">
                              {billingStatus?.trialRemaining
                                ? `${billingStatus.trialRemaining} day${billingStatus.trialRemaining > 1 ? "s" : ""} remaining. Add a payment method to continue.`
                                : "Add a payment method to continue using WorkHelm."}
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Active subscription */}
                    {isSubscribed && (
                      <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                        <div className="flex items-start gap-3">
                          <div className="h-8 w-8 rounded-full bg-green-100 flex items-center justify-center shrink-0">
                            <Check className="h-4 w-4 text-green-600" />
                          </div>
                          <div>
                            <p className="font-semibold text-green-800">
                              You&apos;re on the{" "}
                              <Badge variant="default" className="ml-1 bg-green-600">
                                {billingStatus?.plan}
                              </Badge>{" "}
                              plan.
                            </p>
                            <p className="text-sm text-green-600 mt-1">
                              Manage your payment methods and invoices from the Stripe billing portal.
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Manage billing button */}
                    {(isSubscribed || billingStatus?.hasPaymentMethod) && (
                      <Button
                        variant="outline"
                        onClick={handlePortal}
                        disabled={portalLoading}
                        className="w-full sm:w-auto"
                      >
                        {portalLoading ? (
                          <>
                            <Loader2 className="h-4 w-4 mr-2 animate-spin" /> Loading...
                          </>
                        ) : (
                          <>
                            <ExternalLink className="h-4 w-4 mr-2" /> Manage Billing
                          </>
                        )}
                      </Button>
                    )}

                    {/* Sync button */}
                    {isSubscribed && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={handleSync}
                        disabled={syncLoading}
                        className="ml-2"
                      >
                        {syncLoading ? (
                          <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                        ) : (
                          <RefreshCw className="h-4 w-4 mr-1" />
                        )}
                        Refresh status
                      </Button>
                    )}

                    {/* Canceled banner */}
                    {isCanceled && (
                      <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4">
                        <p className="font-semibold text-yellow-800">
                          Subscription canceled — access ends at period end.
                        </p>
                        <p className="text-sm text-yellow-600 mt-1">
                          Reactivate your subscription in the Stripe Billing Portal to keep using WorkHelm.
                        </p>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            {/* Plan Comparison */}
            <Card>
              <CardHeader>
                <CardTitle>Available Plans</CardTitle>
                <CardDescription>Choose the plan that fits your business</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="grid gap-4 md:grid-cols-3">
                  {/* Free — always available */}
                  <div className={`border rounded-xl p-6 ${billingStatus?.plan === "FREE" ? "border-primary ring-1 ring-primary" : ""}`}>
                    <h3 className="text-lg font-bold text-gray-900">Free</h3>
                    <p className="text-3xl font-bold mt-2">
                      $0<span className="text-sm font-normal text-gray-500">/mo</span>
                    </p>
                    <ul className="mt-4 space-y-2">
                      {[
                        "1 user",
                        "Up to 5 leads",
                        "Lead & customer management",
                      ].map((f) => (
                        <li key={f} className="flex items-center gap-2 text-sm text-gray-600">
                          <Check className="h-4 w-4 text-green-500 shrink-0" /> {f}
                        </li>
                      ))}
                    </ul>
                    {billingStatus?.plan === "FREE" ? (
                      <Button className="w-full mt-6" variant="outline" disabled>
                        Current Plan
                      </Button>
                    ) : (
                      <p className="text-xs text-gray-400 text-center mt-6">Cancel via Stripe Billing Portal</p>
                    )}
                  </div>

                  {/* Starter & Pro */}
                    <>
                      {/* Starter */}
                      <div className={`border rounded-xl p-6 ${isPlanCurrent("STARTER") ? "border-primary ring-1 ring-primary" : ""}`}>
                        <h3 className="text-lg font-bold text-gray-900">Starter</h3>
                        <p className="text-3xl font-bold mt-2">
                          $29<span className="text-sm font-normal text-gray-500">/mo</span>
                        </p>
                        <ul className="mt-4 space-y-2">
                          {[
                            "2 user seats",
                            "Up to 250 leads",
                            "Lead & customer management",
                            "Estimate tracking",
                            "Follow-up reminders",
                            "Sales pipeline (kanban)",
                            "Message templates",
                            "Basic reports",
                          ].map((f) => (
                            <li key={f} className="flex items-center gap-2 text-sm text-gray-600">
                              <Check className="h-4 w-4 text-green-500 shrink-0" /> {f}
                            </li>
                          ))}
                        </ul>
                        <Button
                          className="w-full mt-6"
                          variant={isPlanCurrent("STARTER") ? "outline" : "default"}
                          disabled={isPlanCurrent("STARTER") || checkoutLoading || !isStripeReady}
                          onClick={() => handleCheckout("starter")}
                        >
                          {isPlanCurrent("STARTER")
                            ? "Current Plan"
                            : billingStatus === null
                              ? "Loading..."
                              : !isStripeReady
                                ? "Coming Soon"
                                : checkoutLoading
                                  ? "Loading..."
                                  : "Choose Starter"}
                        </Button>
                      </div>

                      {/* Pro */}
                      <div className={`border rounded-xl p-6 bg-gradient-to-b from-primary/5 to-white ${isPlanCurrent("PRO") ? "border-primary ring-1 ring-primary" : "border-primary/30"}`}>
                        <div className="flex items-center gap-2">
                          <h3 className="text-lg font-bold text-gray-900">Pro</h3>
                          <Badge className="bg-primary text-white">Popular</Badge>
                        </div>
                        <p className="text-3xl font-bold mt-2">
                          $59<span className="text-sm font-normal text-gray-500">/mo</span>
                        </p>
                        <ul className="mt-4 space-y-2">
                          {[
                            "Up to 5 user seats",
                            "Unlimited leads",
                            "Everything in Starter",
                            "Priority support",
                            "Advanced reporting (coming soon)",
                            "Custom templates (coming soon)",
                          ].map((f) => (
                            <li key={f} className="flex items-center gap-2 text-sm text-gray-600">
                              <Check className="h-4 w-4 text-green-500 shrink-0" /> {f}
                            </li>
                          ))}
                        </ul>
                        <Button
                          className="w-full mt-6"
                          variant={isPlanCurrent("PRO") ? "outline" : "default"}
                          disabled={isPlanCurrent("PRO") || checkoutLoading || !isStripeReady}
                          onClick={() => handleCheckout("pro")}
                        >
                          {isPlanCurrent("PRO")
                            ? "Current Plan"
                            : billingStatus === null
                              ? "Loading..."
                              : !isStripeReady
                                ? "Coming Soon"
                                : checkoutLoading
                                  ? "Loading..."
                                  : billingStatus?.plan === "STARTER"
                                    ? "Upgrade to Pro"
                                    : "Choose Pro"}
                        </Button>
                      </div>
                    </>
                </div>
              </CardContent>
            </Card>

            {/* Billing History */}
            {isStripeReady && billingStatus?.hasPaymentMethod && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <FileText className="h-5 w-5" /> Billing History
                  </CardTitle>
                  <CardDescription>Recent invoices and payments</CardDescription>
                </CardHeader>
                <CardContent>
                  {historyLoading ? (
                    <div className="text-center py-6">
                      <Loader2 className="h-6 w-6 animate-spin mx-auto text-gray-400" />
                      <p className="text-sm text-gray-500 mt-2">Loading invoices...</p>
                    </div>
                  ) : billingHistory.length === 0 ? (
                    <div className="text-center py-6 text-gray-500">
                      <FileText className="h-8 w-8 mx-auto mb-2 text-gray-300" />
                      <p className="text-sm">No billing history yet.</p>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {billingHistory.map((invoice) => (
                        <div
                          key={invoice.id}
                          className="flex items-center justify-between p-3 bg-gray-50 rounded-lg"
                        >
                          <div>
                            <p className="text-sm font-medium text-gray-900">
                              {formatDate(invoice.date)}
                            </p>
                            <p className="text-xs text-gray-500">
                              {invoice.periodStart && invoice.periodEnd
                                ? `${formatDate(invoice.periodStart)} – ${formatDate(invoice.periodEnd)}`
                                : ""}
                            </p>
                          </div>
                          <div className="flex items-center gap-3">
                            <Badge variant="secondary" className="capitalize">
                              {invoice.status}
                            </Badge>
                            <span className="text-sm font-semibold text-gray-900">
                              ${invoice.amount.toFixed(2)} {invoice.currency.toUpperCase()}
                            </span>
                            {invoice.invoicePdf && (
                              <a
                                href={invoice.invoicePdf}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary hover:text-primary/80"
                              >
                                <FileText className="h-4 w-4" />
                              </a>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

type AutomationSettings = {
  automationEnabled: boolean;
  simulatedDelivery: boolean;
  sendingMode: "manual" | "automatic";
  estimateFollowUpDays: number[];
  leadFollowUpDays: number[];
  businessHoursStart: number | null;
  businessHoursEnd: number | null;
  dailySendCap: number | null;
  preferredChannel: "EMAIL" | "SMS" | null;
};

type ActivityEntry = {
  id: string;
  kind: string;
  detail: string;
  createdAt: string;
};

const ACTIVITY_LABELS: Record<string, string> = {
  DRAFT_CREATED: "Draft created",
  SIMULATED_SEND: "Simulated send",
  AWAITING_REVIEW: "Awaiting review",
  AUTOMATION_PAUSED: "Automation paused",
  SKIPPED_OPTOUT: "Skipped (opt-out)",
};

const ACTIVITY_COLORS: Record<string, string> = {
  DRAFT_CREATED: "bg-purple-100 text-purple-800 border-purple-200",
  SIMULATED_SEND: "bg-blue-100 text-blue-800 border-blue-200",
  AWAITING_REVIEW: "bg-amber-100 text-amber-800 border-amber-200",
  AUTOMATION_PAUSED: "bg-red-100 text-red-800 border-red-200",
  SKIPPED_OPTOUT: "bg-gray-100 text-gray-800 border-gray-200",
};

function Toggle({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onChange}
      disabled={disabled}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none disabled:opacity-50 ${
        checked ? "bg-primary" : "bg-gray-300"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-4" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

function AiAutomationCard() {
  const { toast } = useToast();
  const [settings, setSettings] = useState<AutomationSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    fetch("/api/settings/automation")
      .then((r) => (r.ok ? r.json() : null))
      .then(setSettings)
      .catch(() => setSettings(null));
  }, []);

  if (!settings) {
    return <p className="text-sm text-gray-500">Loading automation settings...</p>;
  }

  const setDay = (i: number, v: string) => {
    const days = [...settings.estimateFollowUpDays];
    days[i] = parseInt(v, 10) || 1;
    setSettings({ ...settings, estimateFollowUpDays: days });
  };

  const setLeadDay = (i: number, v: string) => {
    const days = [...(settings.leadFollowUpDays ?? [])];
    days[i] = parseInt(v, 10) || 1;
    setSettings({ ...settings, leadFollowUpDays: days });
  };

  async function save() {
    if (!settings) return;
    setSaving(true);
    try {
      const res = await fetch("/api/settings/automation", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
      });
      if (!res.ok) {
        toast({ title: "Could not save automation settings", variant: "destructive" });
        return;
      }
      setSettings(await res.json());
      toast({ title: "Automation settings saved" });
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    setRunning(true);
    try {
      const res = await fetch("/api/automation/tick", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        toast({ title: "Automation run failed", variant: "destructive" });
        return;
      }
      if (!data.ran) {
        toast({ title: "Automation is off", description: "Enable it and save first." });
      } else {
        toast({
          title: "Automation run complete",
          description: `${data.draftsCreated} drafts created, ${data.simulatedSends} simulated sends, ${data.awaitingReview} awaiting review, ${data.paused} paused, ${data.skippedOptOut} skipped (opt-out).`,
        });
      }
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-semibold text-gray-900">Estimate follow-up automation</h3>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-700">Automation enabled (master switch)</p>
          <p className="text-xs text-gray-500">
            Creates follow-up drafts at the intervals below.{" "}
            {settings.sendingMode === "automatic"
              ? settings.simulatedDelivery ? "Due drafts are logged as simulated, with no real email." : "Due drafts send only when real email delivery has been enabled for your workspace."
              : "Drafts wait for your approval before sending."}
          </p>
        </div>
        <Toggle
          checked={settings.automationEnabled}
          onChange={() =>
            setSettings({ ...settings, automationEnabled: !settings.automationEnabled })
          }
        />
      </div>
      <div className="flex items-center gap-3 flex-wrap">
        <p className="text-sm font-medium text-gray-700">Follow up after (days):</p>
        {settings.estimateFollowUpDays.map((d, i) => (
          <Input
            key={i}
            type="number"
            min={1}
            max={30}
            value={d}
            onChange={(e) => setDay(i, e.target.value)}
            className="w-20"
          />
        ))}
        {settings.estimateFollowUpDays.length < 10 && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setSettings({
                ...settings,
                estimateFollowUpDays: [
                  ...settings.estimateFollowUpDays,
                  (settings.estimateFollowUpDays.at(-1) ?? 3) + 4,
                ],
              })
            }
          >
            + Add step
          </Button>
        )}
        {settings.estimateFollowUpDays.length > 1 && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setSettings({
                ...settings,
                estimateFollowUpDays: settings.estimateFollowUpDays.slice(0, -1),
              })
            }
          >
            - Remove last
          </Button>
        )}
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-700">Send follow-ups automatically</p>
          <p className="text-xs text-gray-500">
            Off (recommended): every follow-up waits for your approval. On: due
            follow-ups go out on their own. Every stop rule - replies, opt-outs,
            won/lost, unsubscribes - still applies in both modes.
            {!settings.automationEnabled && (
              <span className="block mt-1 font-medium text-amber-700">
                Automation is paused right now (master switch above is off), so
                nothing runs in either mode until you re-enable it.
              </span>
            )}
          </p>
        </div>
        <Toggle
          checked={settings.sendingMode === "automatic"}
          onChange={() =>
            setSettings({
              ...settings,
              sendingMode: settings.sendingMode === "automatic" ? "manual" : "automatic",
            })
          }
        />
      </div>
      <div className="border-t pt-4 space-y-2">
        <p className="text-sm font-semibold text-gray-900">New-lead follow-ups</p>
        <p className="text-xs text-gray-500">
          Follow up with leads who have not received an estimate yet. Once you send
          an estimate, the lead sequence stops and the estimate sequence takes over.
        </p>
        <div className="flex items-center gap-3 flex-wrap">
          <p className="text-sm font-medium text-gray-700">Follow up after (days):</p>
          {(settings.leadFollowUpDays ?? []).map((d, i) => (
            <Input
              key={i}
              type="number"
              min={1}
              max={30}
              value={d}
              onChange={(e) => setLeadDay(i, e.target.value)}
              className="w-20"
            />
          ))}
          {(settings.leadFollowUpDays ?? []).length < 10 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                setSettings({
                  ...settings,
                  leadFollowUpDays: [
                    ...(settings.leadFollowUpDays ?? []),
                    ((settings.leadFollowUpDays ?? []).at(-1) ?? 0) + 3,
                  ],
                })
              }
            >
              + Add step
            </Button>
          )}
          {(settings.leadFollowUpDays ?? []).length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                setSettings({
                  ...settings,
                  leadFollowUpDays: (settings.leadFollowUpDays ?? []).slice(0, -1),
                })
              }
            >
              - Remove last
            </Button>
          )}
          {(settings.leadFollowUpDays ?? []).length === 0 && (
            <span className="text-xs text-gray-400">Off - add a step to enable.</span>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-gray-700">Simulated delivery only</p>
          <p className="text-xs text-gray-500">
            Approved drafts are marked delivered and logged. No real message is ever sent.
          </p>
        </div>
        <Toggle checked={true} disabled />
      </div>
      <div className="border-t pt-4 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-gray-700">Preferred channel</p>
            <p className="text-xs text-gray-500">
              Stored preference only - nothing is sent on any channel in this build.
            </p>
          </div>
          <div className="flex gap-2">
            {(["EMAIL", "SMS"] as const).map((ch) => (
              <Button
                key={ch}
                variant={settings.preferredChannel === ch ? "default" : "outline"}
                size="sm"
                onClick={() => setSettings({ ...settings, preferredChannel: ch })}
              >
                {ch === "EMAIL" ? "Email" : "SMS"}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-gray-700">Delivery window (business hours)</p>
            <p className="text-xs text-gray-500">
              Local hours in your account timezone. Deliveries outside the window wait. Leave blank for any time.
            </p>
          </div>
          <div className="flex items-center gap-2 text-sm text-gray-600">
            <Input
              type="number" min={0} max={23} placeholder="--"
              value={settings.businessHoursStart ?? ""}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  businessHoursStart: e.target.value === "" ? null : Math.min(23, Math.max(0, parseInt(e.target.value) || 0)),
                })
              }
              className="w-16"
            />
            <span>to</span>
            <Input
              type="number" min={0} max={23} placeholder="--"
              value={settings.businessHoursEnd ?? ""}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  businessHoursEnd: e.target.value === "" ? null : Math.min(23, Math.max(0, parseInt(e.target.value) || 0)),
                })
              }
              className="w-16"
            />
          </div>
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-gray-700">Daily delivery limit</p>
            <p className="text-xs text-gray-500">
              Maximum deliveries per day (currently simulated deliveries only). Leave blank for no limit.
            </p>
          </div>
          <Input
            type="number" min={1} max={500} placeholder="--"
            value={settings.dailySendCap ?? ""}
            onChange={(e) =>
              setSettings({
                ...settings,
                dailySendCap: e.target.value === "" ? null : Math.max(1, parseInt(e.target.value) || 1),
              })
            }
            className="w-20"
          />
        </div>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <Button onClick={save} disabled={saving}>
          {saving ? "Saving..." : "Save automation settings"}
        </Button>
        <Button variant="outline" onClick={runNow} disabled={running}>
          {running ? "Running..." : "Run automation now"}
        </Button>
      </div>
    </div>
  );
}

function AiActivityCard() {
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);

  useEffect(() => {
    fetch("/api/activity?limit=20")
      .then((r) => (r.ok ? r.json() : []))
      .then(setEntries)
      .catch(() => setEntries([]));
  }, []);

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-gray-900">Automation activity</h3>
      {!entries ? (
        <p className="text-sm text-gray-500">Loading activity...</p>
      ) : entries.length === 0 ? (
        <p className="text-sm text-gray-500">
          No automation activity yet. Enable automation and run it to see history here.
        </p>
      ) : (
        <div className="space-y-2">
          {entries.map((e) => (
            <div key={e.id} className="flex items-start gap-2 text-sm">
              <Badge className={ACTIVITY_COLORS[e.kind] || "bg-gray-100 text-gray-800 border-gray-200"}>
                {ACTIVITY_LABELS[e.kind] || e.kind}
              </Badge>
              <div className="flex-1">
                <p className="text-gray-700">{e.detail}</p>
                <p className="text-xs text-gray-400">
                  {new Date(e.createdAt).toLocaleString()}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
