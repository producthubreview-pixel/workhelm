import { pilotFixture, pilotTimeAllowed, readPilotFence } from "@/lib/pilot-fence";
// Follow-up automation for WorkHelm Stage 3 (LOCAL STAGING ONLY).
//
// Hard rules:
// - Automation is OFF unless the owner enables it (AutomationSetting.automationEnabled).
// - Delivery is simulated by default: completing an approved due draft stamps the row and
//   writes an audit log entry. Real email delivery happens only when the environment
//   sets EMAIL_OUTBOUND_ENABLED=true, and even then sendEmail is fail-closed to the
//   single EMAIL_TEST_RECIPIENT address - no customer address can receive mail from
//   this environment. Only owner-approved drafts (approvedAt set) are delivered,
//   with the owner's saved draft text, and every stop guard still applies.
// - Stop guards: opted-out contacts and non-actionable estimate statuses
//   (DRAFT/ACCEPTED/DECLINED/EXPIRED) pause automation for that estimate.
// - Every action is written to ActivityLog for an auditable history.

import { randomBytes } from "crypto";
import { readFileSync, writeFileSync } from "fs";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { composeEstimateFollowUp, composeLeadFollowUp } from "@/lib/ai";
import { sendEmailWithId, isOutboundEmailEnabled, isMockProviderEnabled } from "@/lib/email";
import { generateUnsubscribeUrl } from "@/lib/unsubscribe";
import { recordUsage } from "@/lib/usage";
import { safeTimeZone } from "@/lib/reporting";

export type AutomationSettings = {
  automationEnabled: boolean;
  simulatedDelivery: boolean;
  sendingMode: "manual" | "automatic";
  estimateFollowUpDays: number[];
  leadFollowUpDays: number[];
  businessHoursStart: number | null;
  businessHoursEnd: number | null;
  dailySendCap: number | null;
  preferredChannel: string | null;
  reviewRequestsEnabled: boolean;
  reviewRequestTrigger: string;
  reviewRequestDelayDays: number;
  reactivationEnabled: boolean;
  reactivationAfterDays: number;
};

export async function getAutomationSettings(
  userId: string
): Promise<AutomationSettings> {
  const row = await db.automationSetting.findUnique({ where: { userId } });
  if (!row) {
    return {
      automationEnabled: false,
      simulatedDelivery: true,
      sendingMode: "manual",
      estimateFollowUpDays: [3, 7],
      leadFollowUpDays: [],
      businessHoursStart: null,
      businessHoursEnd: null,
      dailySendCap: null,
      preferredChannel: null,
      reviewRequestsEnabled: false,
      reviewRequestTrigger: "manual",
      reviewRequestDelayDays: 3,
      reactivationEnabled: false,
      reactivationAfterDays: 14,
    };
  }
  return {
    automationEnabled: row.automationEnabled,
    simulatedDelivery: row.simulatedDelivery,
    sendingMode: row.sendingMode === "automatic" ? "automatic" : "manual",
    estimateFollowUpDays:
      row.estimateFollowUpDays.length > 0 ? row.estimateFollowUpDays : [3, 7],
    leadFollowUpDays: row.leadFollowUpDays ?? [],
    businessHoursStart: row.businessHoursStart,
    businessHoursEnd: row.businessHoursEnd,
    dailySendCap: row.dailySendCap,
    preferredChannel: row.preferredChannel,
    reviewRequestsEnabled: false,
    reviewRequestTrigger: row.reviewRequestTrigger,
    reviewRequestDelayDays: row.reviewRequestDelayDays,
    reactivationEnabled: false,
    reactivationAfterDays: row.reactivationAfterDays,
  };
}

// Audit entries are append-only: the application has no update or delete path
// for ActivityLog rows. Dedupe uses a deterministic id (kind + followUp + UTC
// day) with a primary-key catch, so parallel ticks cannot double-log the same
// event for the same draft even when they race.
function dayStamp(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Calendar-day arithmetic in the account's timezone: "follow up after N days"
// means N calendar days at the same local wall-clock time, so a follow-up due
// "2 days later at 10am" stays at 10am local across a DST transition instead
// of drifting an hour. Offset math uses Intl only (no new dependencies).
function tzOffsetMs(d: Date, timeZone: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
  const p = Object.fromEntries(
    fmt.formatToParts(d).filter((x) => x.type !== "literal").map((x) => [x.type, x.value])
  );
  const hour = +p.hour === 24 ? 0 : +p.hour;
  // formatToParts drops sub-second precision; add it back (same fix as
  // src/lib/reporting.ts) or due times drift ~1s late near local midnight.
  const ms = d.getTime() % 1000;
  return Date.UTC(+p.year, +p.month - 1, +p.day, hour, +p.minute, +p.second) + ms - d.getTime();
}

function currentDateInTz(d: Date, timeZone: string): string {
  // en-CA renders YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function currentHourInTz(d: Date, timeZone: string): number {
  const h = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hour12: false,
  }).format(d);
  const n = parseInt(h, 10);
  return n === 24 ? 0 : n;
}

function addCalendarDays(date: Date, days: number, timeZone: string): Date {
  const off = tzOffsetMs(date, timeZone);
  const localNaive = date.getTime() + off;
  const targetNaive = localNaive + days * 86400000;
  let ts = targetNaive;
  for (let i = 0; i < 3; i++) {
    ts = targetNaive - tzOffsetMs(new Date(ts), timeZone);
  }
  return new Date(ts);
}

// Reply-matching token: unique per automation draft, embedded in the reply-to
// address (reply+<token>@) when real delivery exists, so an inbound reply can
// be matched to exactly one follow-up row and thereby to its sequence.
export function generateReplyToken(): string {
  return randomBytes(9).toString("base64url");
}

// Extracts the owner-approved subject/body from a draft's notes. Drafts are
// stored as "[...DRAFT marker...]\n\nSubject: <subject>\n\n<body>", but the
// owner can edit the text before approving, so parsing tolerates missing
// pieces and never invents content.
function parseApprovedDraft(
  notes: string | null,
  title: string
): { subject: string; body: string } {
  const fallbackSubject =
    title.replace(/^\[DRAFT\]\s*/, "").trim() || "Follow-up";
  const text = (notes ?? "").trim();
  if (!text) return { subject: fallbackSubject, body: fallbackSubject };
  const m = /(?:^|\n)Subject:[ \t]*(\S[^\n]*)?\n/.exec(text);
  if (m && m.index !== undefined && m[1]) {
    const body = text.slice(m.index + m[0].length).trim();
    if (body) return { subject: m[1].trim(), body };
  }
  const cleaned = text
    .replace(/^\[[^\]\n]*DRAFT[^\]\n]*\][ \t]*(\n)?/, "")
    .trim();
  return { subject: fallbackSubject, body: cleaned || fallbackSubject };
}

// Returns a previously claimed daily-cap slot when a real send did not happen.
async function refundDailyCapClaim(userId: string, day: string): Promise<void> {
  await db.$executeRaw`
    UPDATE "DailySendCounter"
    SET "count" = "count" - 1
    WHERE "userId" = ${userId} AND "day" = ${day} AND "count" > 0`;
}

async function log(
  userId: string,
  kind: string,
  detail: string,
  refs: { followUpId?: string | null; estimateId?: string | null; leadId?: string | null } = {}
) {
  const scope = refs.followUpId ?? refs.estimateId ?? "general";
  const id = `log_${kind}_${scope}_${dayStamp(new Date())}`.slice(0, 191);
  try {
    return await db.activityLog.create({
      data: {
        id,
        userId,
        kind,
        detail,
        followUpId: refs.followUpId ?? null,
        estimateId: refs.estimateId ?? null,
        leadId: refs.leadId ?? null,
      },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return db.activityLog.findUnique({ where: { id } });
    }
    throw err;
  }
}

export type TickResult = {
  ran: boolean;
  reason?: string;
  draftsCreated: number;
  simulatedSends: number;
  realSends: number;
  awaitingReview: number;
  paused: number;
  skippedOptOut: number;
  // Scheduling recovery accounting: stale pre-handoff leases this tick
  // reclaimed (never dispatched), and drafts currently held HANDED_OFF
  // (uncertain outcome, awaiting owner review - never auto-resent).
  reclaimedStale: number;
  heldUnknown: number;
};

// One automation cycle for a single owner. Manual trigger via API; a real
// cron/scheduler binding is platform infrastructure and out of local scope.
export async function runAutomationTick(
  userId: string,
  origin: "manual" | "cron" = "manual"
): Promise<TickResult> {
  const pilot = readPilotFence();
  const res: TickResult = {
    ran: false,
    draftsCreated: 0,
    simulatedSends: 0,
    realSends: 0,
    awaitingReview: 0,
    paused: 0,
    skippedOptOut: 0,
    reclaimedStale: 0,
    heldUnknown: 0,
  };
  const allow = (process.env.WORKHELM_CRON_USER_IDS ?? "").split(",").map((id) => id.trim());
  if (process.env.FOLLOWUP_AUTOSEND_ENABLED !== "true" || !allow.includes(userId)) {
    return { ...res, reason: "automation not enabled for this account" };
  }
  const now = new Date();
  if (pilot === false || (pilot && (origin !== "manual" || pilot.userId !== userId || allow.length !== 1 ||
      !pilotTimeAllowed(pilot, now)))) return { ...res, reason: "pilot is closed or misconfigured" };
  const settings = await getAutomationSettings(userId);
  if (pilot && (!settings.automationEnabled || settings.simulatedDelivery ||
      settings.sendingMode !== "manual" || settings.dailySendCap !== 1 || settings.preferredChannel !== "EMAIL" ||
      settings.businessHoursStart !== 9 || settings.businessHoursEnd !== 17)) {
    return { ...res, reason: "pilot is closed or misconfigured" };
  }
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) return { ...res, ran: false, reason: "unknown user" };
  if (pilot && (user.email !== pilot.owner || user.timezone !== "America/New_York")) return res;
  const tz = safeTimeZone(user.timezone);
  // Meter every tick attempt (counts only; costs stay unknown).
  await recordUsage(userId, tz, origin === "cron" ? { cronTicks: 1 } : { manualTicks: 1 });
  if (!settings.automationEnabled) {
    res.reason = "automation disabled";
    return res;
  }
  res.ran = true;
  const businessName = user.businessName ?? user.name ?? "";

  // Stop guard: pause automation drafts for estimates that left the actionable set.
  if (!pilot) {
  const closedEstimates = await db.estimate.findMany({
    where: {
      userId,
      status: { in: ["ACCEPTED", "DECLINED", "EXPIRED", "DRAFT"] },
      followUps: { some: { title: { startsWith: "[DRAFT] " }, status: "OPEN" } },
    },
    include: {
      followUps: {
        where: {
          title: { startsWith: "[DRAFT] " },
          status: "OPEN",
          // Stage 6 review-request drafts exist BECAUSE the estimate was
          // accepted; the closed-estimate stop guard must not cancel them.
          // NULL-safe: SQL NOT IN would silently skip NULL-category rows.
          OR: [
            { templateCategory: null },
            { templateCategory: { notIn: ["REVIEW_REQUEST"] } },
          ],
        },
      },
    },
  });
  for (const est of closedEstimates) {
    for (const fu of est.followUps) {
      const claimed = await db.followUp.updateMany({
        where: { id: fu.id, status: "OPEN" },
        data: {
          status: "CANCELLED",
          approvedAt: null,
          notes: `${fu.notes ?? ""}\n\n[CANCELLED - estimate is ${est.status}; automation stopped]`,
        },
      });
      if (claimed.count === 0) continue; // another worker transitioned it first
      await log(
        userId,
        "AUTOMATION_PAUSED",
        `Cancelled draft "${fu.title}" because estimate "${est.title}" is ${est.status}.`,
        { followUpId: fu.id, estimateId: est.id, leadId: est.leadId }
      );
      res.paused++;
    }
  }

  // Draft creation at configured intervals for actionable estimates.
  const actionable = await db.estimate.findMany({
    where: { userId, status: { in: ["SENT", "FOLLOW_UP_DUE"] } },
    include: {
      lead: { select: { id: true, firstName: true, optedOut: true } },
      customer: { select: { id: true, name: true, optedOut: true } },
    },
  });
  // Owner-customized template (Templates page) takes precedence over the
  // built-in composer text. Still a template draft - labeled, no AI.
  const customFollowUpTemplate = await db.messageTemplate.findFirst({
    where: { userId, category: "FOLLOW_UP", enabled: true },
    orderBy: { updatedAt: "desc" },
    select: { subject: true, body: true, name: true },
  });
  for (const est of actionable) {
    const optedOut = est.lead?.optedOut || est.customer?.optedOut;
    if (optedOut) {
      await log(
        userId,
        "SKIPPED_OPTOUT",
        `Skipped follow-up automation for estimate "${est.title}" - contact has opted out.`,
        { estimateId: est.id, leadId: est.leadId }
      );
      res.skippedOptOut++;
      continue;
    }
    // Stop rule: a customer reply stops the whole estimate sequence. Once any
    // row for this estimate carries stoppedReason REPLIED, no new drafts are
    // created for it ever again.
    const sequenceStopped = await db.followUp.findFirst({
      where: {
        estimateId: est.id,
        userId,
        stoppedReason: { in: ["REPLIED", "OWNER_STOPPED"] },
      },
      select: { id: true },
    });
    if (sequenceStopped) continue;
    const contactFirstName =
      est.lead?.firstName ?? est.customer?.name?.split(" ")[0] ?? "there";
    // Scheduling anchor: normally the estimate's creation; a revise/resend
    // re-anchors the sequence (followUpAnchorAt) so follow-ups are timed from
    // the latest version the customer saw.
    const anchor = est.followUpAnchorAt ?? est.createdAt;
    for (let step = 0; step < settings.estimateFollowUpDays.length; step++) {
      const days = settings.estimateFollowUpDays[step];
      const dueAt = addCalendarDays(anchor, days, tz);
      if (dueAt > now) continue; // not due yet
      // The anchor epoch is part of the id: a revise/resend re-anchors the
      // sequence, so its steps get fresh ids and completed history never
      // blocks the restarted sequence (no duplicates, no suppression).
      const anchorTag = Math.floor(anchor.getTime() / 1000);
      const draftId = `draftfu_est_${est.id}_s${step}_a${anchorTag}`;
      const existing = await db.followUp.findUnique({ where: { id: draftId } });
      if (existing) continue; // already drafted (idempotent)
      let draft;
      try {
        draft = await composeEstimateFollowUp({
        businessName,
        contactFirstName,
        estimateTitle: est.title,
        amount: est.amount,
        daysSinceSent: Math.floor(
          (now.getTime() - anchor.getTime()) / 86400000
        ),
        customTemplate: customFollowUpTemplate,
        phone: user.phone ?? "the business contact on your estimate",
        expires: est.expiresAt ? est.expiresAt.toLocaleDateString("en-US", { timeZone: tz }) : "the stated expiration date",
      });
      } catch (err) {
        // Provider/compose failure: skip this step this tick, fail closed, and
        // record a reviewable error in the activity feed (deduped per estimate
        // per day). Nothing is sent.
        console.error("[automation] compose failed:", err);
        await log(
          userId,
          "DRAFT_FAILED",
          `Could not compose follow-up draft #${step + 1} for estimate "${est.title}" (${err instanceof Error ? err.message : "unknown error"}). The step was skipped; nothing was sent.`,
          { estimateId: est.id, leadId: est.leadId }
        );
        continue;
      }
      try {
        const created = await db.$transaction(async (tx) => {
          // Serialize draft creation with an estimate decision, which updates
          // this same row before cancelling drafts in its transaction.
          const current = await tx.$queryRaw<{ id: string; followUpAnchorAt: Date | null }[]>`
            SELECT id, "followUpAnchorAt" FROM "Estimate" WHERE id = ${est.id} AND "userId" = ${userId}
              AND status IN ('SENT', 'FOLLOW_UP_DUE') AND "jobCompletedAt" IS NULL
            FOR UPDATE`;
          if (!current.length || current[0].followUpAnchorAt?.getTime() !== est.followUpAnchorAt?.getTime()) return false;
          await tx.followUp.create({
          data: {
            id: draftId,
            userId,
            title: `[DRAFT] Follow up #${step + 1}: ${est.title}`,
            dueAt,
            leadId: est.leadId,
            customerId: est.customerId,
            estimateId: est.id,
            templateCategory: "FOLLOW_UP",
            status: "OPEN",
            sequence: "ESTIMATE",
            replyToken: generateReplyToken(),
            notes: `[${draft.aiGenerated ? "AI DRAFT" : "TEMPLATE DRAFT - NO AI"} - ${settings.sendingMode === "automatic" ? "sends automatically when due" : "review before sending"}${settings.simulatedDelivery ? " (simulated - no real message)" : ""}]\n\nSubject: ${draft.subject}\n\n${draft.body}`,
          },
        });
          return true;
        });
        if (!created) continue;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === "P2002"
        ) {
          continue; // a parallel tick created it first
        }
        throw err;
      }
      await log(
        userId,
        "DRAFT_CREATED",
        `Created follow-up draft #${step + 1} for estimate "${est.title}" (${days}-day interval). Awaiting review.`,
        { followUpId: draftId, estimateId: est.id, leadId: est.leadId }
      );
      res.draftsCreated++;
    }
  }

  // ── Lead-sequence stop guards (WON/LOST, transitioned, opted out) ──
  // A lead's sequence stops when the lead is closed (WON/LOST) or when it has
  // transitioned to the estimate sequence (status ESTIMATE_SENT, or an
  // actionable estimate exists). OPEN lead drafts are cancelled so the two
  // sequences can never overlap.
  const openLeadDrafts = (
    await db.followUp.findMany({
      where: {
        userId,
        status: "OPEN",
        id: { startsWith: "draftfu_lead_" },
      },
      select: { id: true, title: true, notes: true, leadId: true },
    })
  ).filter((f) => /_s\d+$/.test(f.id)); // sequenced lead drafts only
  if (openLeadDrafts.length > 0) {
    const leadIds = [...new Set(openLeadDrafts.map((f) => f.leadId).filter((x): x is string => !!x))];
    const leads = await db.lead.findMany({
      where: { id: { in: leadIds } },
      select: {
        id: true,
        status: true,
        optedOut: true,
        estimates: { where: { status: { in: ["SENT", "FOLLOW_UP_DUE", "ACCEPTED"] } }, select: { id: true } },
      },
    });
    const leadById = new Map(leads.map((l) => [l.id, l]));
    for (const fu of openLeadDrafts) {
      const lead = fu.leadId ? leadById.get(fu.leadId) : undefined;
      const transitioned =
        !lead ||
        lead.status === "ESTIMATE_SENT" ||
        lead.estimates.length > 0;
      const closed = lead?.status === "WON" || lead?.status === "LOST";
      const optedOutLead = lead?.optedOut === true;
      if (!transitioned && !closed && !optedOutLead) continue;
      const reason = closed
        ? `lead is ${lead?.status}`
        : optedOutLead
          ? "lead has opted out"
          : "lead moved to the estimate sequence";
      const claimed = await db.followUp.updateMany({
        where: { id: fu.id, status: "OPEN" },
        data: {
          status: "CANCELLED",
          approvedAt: null,
          notes: `${fu.notes ?? ""}\n\n[CANCELLED - ${reason}; lead follow-up sequence stopped]`,
        },
      });
      if (claimed.count === 0) continue;
      await log(
        userId,
        "AUTOMATION_PAUSED",
        `Cancelled lead draft "${fu.title}" - ${reason}.`,
        { followUpId: fu.id, leadId: fu.leadId }
      );
      res.paused++;
    }
  }

  // ── Lead-sequence draft creation ──
  // For actionable leads with no estimate sent yet, create one draft per
  // configured lead interval. leadFollowUpDays empty = lead sequence off.
  if (settings.leadFollowUpDays.length > 0) {
    const leads = await db.lead.findMany({
      where: {
        userId,
        status: { in: ["NEW", "CONTACTED", "FOLLOW_UP"] },
        optedOut: false,
        estimates: { none: { status: { in: ["SENT", "FOLLOW_UP_DUE", "ACCEPTED"] } } },
        followUps: { none: { stoppedReason: { in: ["REPLIED", "OWNER_STOPPED"] } } },
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        serviceRequested: true,
        createdAt: true,
      },
    });
    const customLeadTemplate = await db.messageTemplate.findFirst({
      where: { userId, category: "NEW_LEAD", enabled: true },
      orderBy: { updatedAt: "desc" },
      select: { subject: true, body: true, name: true },
    });
    for (const lead of leads) {
      for (let step = 0; step < settings.leadFollowUpDays.length; step++) {
        const days = settings.leadFollowUpDays[step];
        const dueAt = addCalendarDays(lead.createdAt, days, tz);
        if (dueAt > now) continue;
        const draftId = `draftfu_lead_${lead.id}_s${step}`;
        const existing = await db.followUp.findUnique({ where: { id: draftId } });
        if (existing) continue;
        let draft;
        try {
          draft = await composeLeadFollowUp({
            businessName,
            leadFirstName: lead.firstName,
            serviceRequested: lead.serviceRequested,
            stepNumber: step + 1,
            customTemplate: customLeadTemplate,
            phone: user.phone ?? "the business contact you already have",
          });
        } catch (err) {
          console.error("[automation] lead compose failed:", err);
          await log(
            userId,
            "DRAFT_FAILED",
            `Could not compose lead follow-up draft #${step + 1} for lead ${lead.firstName} ${lead.lastName ?? ""} (${err instanceof Error ? err.message : "unknown error"}). The step was skipped; nothing was sent.`,
            { leadId: lead.id }
          );
          continue;
        }
        try {
          await db.followUp.create({
            data: {
              id: draftId,
              userId,
              title: `[DRAFT] Lead follow up #${step + 1}: ${lead.firstName} ${lead.lastName ?? ""}`.trim(),
              dueAt,
              leadId: lead.id,
              templateCategory: "NEW_LEAD",
              status: "OPEN",
              sequence: "LEAD",
              replyToken: generateReplyToken(),
              notes: `[${draft.aiGenerated ? "AI DRAFT" : "TEMPLATE DRAFT - NO AI"} - ${settings.sendingMode === "automatic" ? "sends automatically when due" : "review before sending"}${settings.simulatedDelivery ? " (simulated - no real message)" : ""}]\n\nSubject: ${draft.subject}\n\n${draft.body}`,
            },
          });
        } catch (err) {
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === "P2002"
          ) {
            continue;
          }
          throw err;
        }
        await log(
          userId,
          "DRAFT_CREATED",
          `Created lead follow-up draft #${step + 1} for ${lead.firstName} ${lead.lastName ?? ""} (${days}-day interval). Awaiting review.`,
          { followUpId: draftId, leadId: lead.id }
        );
        res.draftsCreated++;
      }
    }
  }

  // Interval edits: cancel automation drafts whose step no longer exists.
  // Applies to both sequences with their own configured step counts.
  const maxStep = settings.estimateFollowUpDays.length;
  const maxLeadStep = settings.leadFollowUpDays.length;
  const orphans = await db.followUp.findMany({
    where: {
      userId,
      status: "OPEN",
      id: { startsWith: "draftfu_" },
      title: { startsWith: "[DRAFT] " },
    },
  });
  for (const fu of orphans) {
    const m = /_s(\d+)(?:_a\d+)?$/.exec(fu.id);
    if (!m) continue;
    const step = parseInt(m[1], 10);
    const limit = fu.id.startsWith("draftfu_lead_") ? maxLeadStep : maxStep;
    if (!fu.id.startsWith("draftfu_est_") && !fu.id.startsWith("draftfu_lead_")) continue;
    if (step < limit) continue;
    const claimed = await db.followUp.updateMany({
      where: { id: fu.id, status: "OPEN" },
      data: {
        status: "CANCELLED",
        approvedAt: null,
        notes: `${fu.notes ?? ""}\n\n[CANCELLED - follow-up step ${step + 1} was removed from automation settings]`,
      },
    });
    if (claimed.count === 0) continue;
    await log(
      userId,
      "AUTOMATION_PAUSED",
      `Cancelled draft "${fu.title}" - its interval step was removed from automation settings.`,
      { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
    );
    res.paused++;
  }

  // Interval edits that keep the same step count (reorder or value change):
  // realign existing OPEN automation drafts to the current timing for their
  // step. An approved draft whose schedule moves loses its approval, because
  // the owner approved the old timing, not the new one.
  const remaining = await db.followUp.findMany({
    where: {
      userId,
      status: "OPEN",
      id: { startsWith: "draftfu_" },
      title: { startsWith: "[DRAFT] " },
    },
  });
  for (const fu of remaining) {
    const m = /_s(\d+)(?:_a\d+)?$/.exec(fu.id);
    if (!m || !fu.dueAt) continue;
    const step = parseInt(m[1], 10);
    let expected: Date | null = null;
    if (fu.id.startsWith("draftfu_est_")) {
      if (!fu.estimateId || step >= maxStep) continue;
      const est = await db.estimate.findUnique({
        where: { id: fu.estimateId, userId },
        select: { createdAt: true, followUpAnchorAt: true },
      });
      if (!est) continue;
      expected = addCalendarDays(
        est.followUpAnchorAt ?? est.createdAt,
        settings.estimateFollowUpDays[step],
        tz
      );
    } else if (fu.id.startsWith("draftfu_lead_")) {
      if (!fu.leadId || step >= maxLeadStep) continue;
      const leadRow = await db.lead.findUnique({
        where: { id: fu.leadId, userId },
        select: { createdAt: true },
      });
      if (!leadRow) continue;
      expected = addCalendarDays(
        leadRow.createdAt,
        settings.leadFollowUpDays[step],
        tz
      );
    } else {
      continue;
    }
    if (!expected) continue;
    if (Math.abs(expected.getTime() - fu.dueAt.getTime()) <= 60000) continue;
    const wasApproved = !!fu.approvedAt;
    const claimed = await db.followUp.updateMany({
      where: { id: fu.id, status: "OPEN" },
      data: {
        dueAt: expected,
        ...(wasApproved ? { approvedAt: null } : {}),
      },
    });
    if (claimed.count === 0) continue;
    await log(
      userId,
      "RESCHEDULED",
      `Rescheduled draft "${fu.title}" to match the updated follow-up timing for step ${step + 1}.${wasApproved ? " Approval was cleared because the schedule changed after approval." : ""}`,
      { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
    );
  }

  // PROPOSED RULE (Dan can veto): while the subscription is unpaid or locked,
  // automatic sending is paused. Drafts the owner approves by hand still go
  // out. Access returns on its own when Stripe reports the account active.
  } // pilot never generates, reschedules, or cancels ordinary drafts
  const accountRestricted = user.subscriptionStatus === "unpaid" || user.subscriptionStatus === "locked";
  const autoMode = settings.sendingMode === "automatic" && !accountRestricted;

  // Delivery of approved, due drafts: real email only when outbound is enabled
  // (fail-closed to the test recipient), otherwise simulated. See header.
  const dueDrafts = await db.followUp.findMany({
    where: {
      userId,
      ...(pilot ? { id: pilot.sendId, estimateId: pilot.estimateId, leadId: pilot.leadId, customerId: null, templateCategory: "FOLLOW_UP" as const, approvedAt: { not: null }, sequence: "ESTIMATE" as const } : {}),
      status: "OPEN",
      title: { startsWith: "[DRAFT] " },
      dueAt: { lte: now },
      // Last-second stop: a draft whose sequence was stopped or that already
      // has a reply recorded can never deliver, even if it was approved.
      stoppedReason: null,
      repliedAt: null,
      OR: [
        { deliveryOutcome: null },
        {
          // Stale-lease reclaim: a previous worker leased this draft
          // (IN_FLIGHT, with a dispatch timestamp older than the reclaim
          // window) but died BEFORE the handoff marker - the provider call
          // never started, so the draft provably never reached the provider
          // and re-leasing it is not a resend. HANDED_OFF rows (provider
          // call started, outcome possibly unknown) are NEVER reclaimed
          // automatically: no blind resends on uncertain send status.
          deliveryOutcome: "IN_FLIGHT",
          dispatchStartedAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) },
        },
      ],
    },
  });
  for (const fu of dueDrafts) {
    if (pilot && (!pilotFixture(pilot, fu) || fu.templateCategory !== "FOLLOW_UP" || !fu.approvedAt)) continue;
    // Execution-time stop guards, re-checked at delivery time so a contact who
    // opted out or an estimate that closed AFTER approval is never delivered.
    const [fuLead, fuCustomer, fuEstimate] = await Promise.all([
      fu.leadId
        ? db.lead.findUnique({
            where: { id: fu.leadId, userId },
            select: { optedOut: true, email: true, firstName: true, lastName: true, status: true },
          })
        : null,
      fu.customerId
        ? db.customer.findUnique({
            where: { id: fu.customerId, userId },
            select: { optedOut: true, email: true, name: true },
          })
        : null,
      fu.estimateId
        ? db.estimate.findUnique({ where: { id: fu.estimateId, userId }, select: { status: true } })
        : null,
    ]);
    if ((fu.leadId && !fuLead) || (fu.customerId && !fuCustomer) || (fu.estimateId && !fuEstimate)) continue;
    if (fuLead && ["WON", "LOST"].includes(fuLead.status) && fu.templateCategory !== "REVIEW_REQUEST") continue;
    if (fuLead?.optedOut || fuCustomer?.optedOut) {
      const claimed = await db.followUp.updateMany({
        where: { id: fu.id, status: "OPEN" },
        data: { approvedAt: null },
      });
      if (claimed.count === 0) continue;
      await log(
        userId,
        "SKIPPED_OPTOUT",
        `Skipped delivery of draft "${fu.title}" - the contact has opted out. Approval was cleared.`,
        { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
      );
      res.skippedOptOut++;
      continue;
    }
    // Estimate-lifecycle guard: applies to estimate follow-up drafts only.
    // Review-request drafts exist BECAUSE the estimate was accepted, and
    // reactivation drafts are lead-scoped; acceptance must not block them.
    if (
      fu.templateCategory === "FOLLOW_UP" &&
      fuEstimate &&
      !["SENT", "FOLLOW_UP_DUE"].includes(fuEstimate.status)
    ) {
      const claimed = await db.followUp.updateMany({
        where: { id: fu.id, status: "OPEN" },
        data: { approvedAt: null },
      });
      if (claimed.count === 0) continue;
      await log(
        userId,
        "AUTOMATION_PAUSED",
        `Skipped delivery of draft "${fu.title}" - its estimate is ${fuEstimate.status}. Approval was cleared.`,
        { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
      );
      res.paused++;
      continue;
    }
    // Manual mode (default): a due draft delivers only after owner approval.
    // Automatic mode: automation drafts deliver when due without the approval
    // step; every other stop guard above (opt-out, lifecycle, reply stop, and
    // the business-hours/cap guards below) still applies unchanged. Drafts the
    // owner explicitly de-approved (approvedAt cleared after being set) stay
    // held even in automatic mode - an owner hold always wins.
    const isAutomationDraft = fu.id.startsWith("draftfu_");
    const heldByOwner = !fu.approvedAt && (fu.notes ?? "").includes("[CANCELLED");
    if (!fu.approvedAt && (!autoMode || !isAutomationDraft || heldByOwner)) {
      await log(
        userId,
        "AWAITING_REVIEW",
        `Draft "${fu.title}" is due but not approved - waiting for review. Nothing was sent.`,
        { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
      );
      res.awaitingReview++;
      continue;
    }
    if (!settings.simulatedDelivery && (process.env.FOLLOWUP_REAL_EMAIL_ENABLED !== "true" || !isOutboundEmailEnabled()) && !isMockProviderEnabled()) {
      continue;
    }
    // Execution-time feature gates, re-checked at delivery: switching a
    // feature off after a draft was approved must stop its (simulated)
    // delivery too, not just new draft creation.
    if (
      (fu.templateCategory === "REVIEW_REQUEST" && !settings.reviewRequestsEnabled) ||
      (fu.templateCategory === "REACTIVATION" && !settings.reactivationEnabled)
    ) {
      const claimed = await db.followUp.updateMany({
        where: { id: fu.id, status: "OPEN" },
        data: {
          status: "CANCELLED",
          approvedAt: null,
          notes: `${fu.notes ?? ""}\n\n[CANCELLED - the ${fu.templateCategory === "REVIEW_REQUEST" ? "review-request" : "reactivation"} feature was switched off in automation settings]`,
        },
      });
      if (claimed.count === 0) continue;
      await log(
        userId,
        "AUTOMATION_PAUSED",
        `Cancelled draft "${fu.title}" - its feature was switched off in automation settings.`,
        { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
      );
      res.paused++;
      continue;
    }
    // Phase 4 safety controls on delivery (simulated now, real-send
    // constraints later): business-hours window in the account timezone and
    // a daily delivery cap. Draft creation is unaffected.
    if (
      settings.businessHoursStart != null &&
      settings.businessHoursEnd != null
    ) {
      const hour = currentHourInTz(now, tz);
      const start = settings.businessHoursStart;
      const end = settings.businessHoursEnd;
      const inWindow =
        start <= end
          ? hour >= start && hour < end
          : hour >= start || hour < end; // overnight window, e.g. 20-6
      if (!inWindow) {
        await log(
          userId,
          "QUEUED_OUTSIDE_HOURS",
          `Draft "${fu.title}" is approved and due, but the current time is outside the configured business hours (${start}:00-${end}:00). It waits for the next run inside the window. Nothing was sent.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
    }
    // Real delivery, private test only: active only when outbound email is
    // enabled in the environment. sendEmail is fail-closed to the configured
    // EMAIL_TEST_RECIPIENT, so no customer address can receive mail from this
    // environment. Content is the owner's approved draft text (notes), never
    // the raw template. Every stop guard above still applies.
    if (isOutboundEmailEnabled() || isMockProviderEnabled()) {
      // In-flight lease: atomically marks the draft as being dispatched so a
      // concurrent worker (multi-instance cron) cannot dispatch the same
      // draft twice - without it, two workers that both pass the guards
      // would both call the provider before either claims. status stays
      // OPEN, so a decision (accept/complete/reply/stop) can still cancel
      // the row mid-flight; finalization re-checks the stop fields and
      // audits instead of pretending nothing went out. dispatchStartedAt
      // lets a LATER tick tell a stale lease (worker died before the
      // handoff marker = never dispatched, safe to reclaim after the
      // reclaim window) from a live one.
      // Lease generation fencing: this worker stamps the lease with its own
      // leasedAt; every later gate (handoff, release, finalize) requires that
      // exact stamp. A stalled worker whose lease was reclaimed by a newer
      // worker can no longer pass any gate, and cannot clear the newer
      // worker's lease. (The handoff CAS below remains the final backstop.)
      const leasedAt = new Date();
      const lease = await db.followUp.updateMany({
        where: {
          id: fu.id,
          status: "OPEN",
          OR: [
            { deliveryOutcome: null },
            // Re-lease of a stale pre-handoff lease: the worker that leased
            // it died before the handoff marker, so the provider call never
            // started and this is provably not a resend.
            {
              deliveryOutcome: "IN_FLIGHT",
              dispatchStartedAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) },
            },
          ],
          repliedAt: null,
          stoppedReason: null,
          // Automatic mode: unapproved automation drafts are claimable; manual
          // mode still requires the owner's approval stamp for exactly-once.
          ...(autoMode && fu.id.startsWith("draftfu_")
            ? {}
            : { approvedAt: { not: null } }),
        },
        data: { deliveryOutcome: "IN_FLIGHT", dispatchStartedAt: leasedAt },
      });
      if (lease.count === 0) continue;
      // Reclaim accounting: this draft was selected with a stale pre-handoff
      // lease (a previous worker died before the provider call - never
      // dispatched), so this tick is recovering it, not resending it.
      if (fu.deliveryOutcome === "IN_FLIGHT") res.reclaimedStale++;
      // TEST HOOK (private staging only, AUTOMATION_TEST_HOOKS=1, never in a
      // production build): pause after the lease so tests can land a stop in
      // the lease -> handoff window and verify the handoff gate blocks it.
      if (process.env.AUTOMATION_TEST_HOOKS === "1" && process.env.NODE_ENV !== "production") {
        try {
          const pauseId = readFileSync("/tmp/p1-pause-after-lease", "utf8").trim();
          if (pauseId === fu.id) {
            writeFileSync("/tmp/p1-pause-after-lease-entered", fu.id);
            // Gate (not a fixed sleep): hold until the test removes the pause
            // file, so the test fully controls when this worker resumes.
            // ~20s ceiling keeps a crashed test from wedging a dev server.
            for (let i = 0; i < 80; i++) {
              await new Promise((r) => setTimeout(r, 250));
              try { readFileSync("/tmp/p1-pause-after-lease", "utf8"); } catch { break; }
            }
          }
        } catch { /* no hook file - normal operation */ }
      }
      // Releases the lease unless a stop has already landed on the row (a
      // cancelled row keeps its decision and is handled at finalization).
      // Matches HANDED_OFF only for the definitive-failure path below, where
      // the provider provably never accepted the message.
      const releaseLease = () =>
        db.followUp.updateMany({
          where: {
            id: fu.id,
            status: "OPEN",
            deliveryOutcome: { in: ["IN_FLIGHT", "HANDED_OFF"] },
            // Generation fence: only the worker that took this lease may
            // release it - a stalled worker cannot clear a newer lease.
            dispatchStartedAt: leasedAt,
            repliedAt: null,
            stoppedReason: null,
          },
          data: { deliveryOutcome: null, dispatchStartedAt: null },
        });
      let capClaimed = false;
      if (settings.dailySendCap != null) {
        const capDay = currentDateInTz(now, tz);
        const capRows = await db.$queryRaw<{ count: number }[]>`
          INSERT INTO "DailySendCounter" ("userId", "day", "count")
          VALUES (${userId}, ${capDay}, 1)
          ON CONFLICT ("userId", "day")
          DO UPDATE SET "count" = "DailySendCounter"."count" + 1
          WHERE "DailySendCounter"."count" < ${settings.dailySendCap}
          RETURNING "count"`;
        if (capRows.length === 0) {
          await releaseLease();
          await log(
            userId,
            "LIMIT_REACHED",
            `Draft "${fu.title}" is approved and due, but the daily delivery limit (${settings.dailySendCap}) is reached. It waits for the next day. Nothing was sent.`,
            { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
          );
          continue;
        }
        capClaimed = true;
      }
      const recipientEmail = fuCustomer?.email ?? fuLead?.email ?? null;
      if (pilot && (!pilotTimeAllowed(pilot, new Date()) || recipientEmail !== pilot.sender)) {
        await releaseLease();
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        continue;
      }
      const replyDomain = process.env.INBOUND_REPLY_DOMAIN?.trim();
      const provider = process.env.INBOUND_REPLY_PROVIDER;
      const postmark = provider === "postmark";
      const postmarkMailbox = process.env.POSTMARK_INBOUND_MAILBOX?.trim().toLowerCase();
      const canRouteIsolated = !!process.env.INBOUND_REPLY_TEST_USER_IDS?.split(",").map(id => id.trim()).includes(userId);
      const validPostmarkMailbox = canRouteIsolated && /^[a-f0-9]{32}$/.test(postmarkMailbox ?? "") &&
        /^[a-zA-Z0-9_-]{32,128}$/.test(process.env.POSTMARK_INBOUND_HOOK_SECRET ?? "");
      const explicitResendReady = canRouteIsolated && !!process.env.RESEND_INBOUND_API_KEY?.trim() && !!process.env.RESEND_INBOUND_WEBHOOK_SECRET?.trim();
      const validResendRoute = !provider || (provider === "resend" && explicitResendReady);
      const replyAddress = fu.replyToken && (postmark
        ? (validPostmarkMailbox ? `${postmarkMailbox}+${fu.replyToken}@inbound.postmarkapp.com` : null)
        : (validResendRoute && replyDomain ? `reply+${fu.replyToken}@${replyDomain}` : null));
      if (!isMockProviderEnabled() && !replyAddress) {
        await releaseLease();
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        await log(userId, "SEND_SKIPPED", "Follow-up sending requires a reply route and reply token.", { followUpId: fu.id });
        continue;
      }
      if (!recipientEmail) {
        await releaseLease();
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        await log(
          userId,
          "SEND_SKIPPED",
          `Approved draft "${fu.title}" has no contact email address. Nothing was sent.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
      // Pre-dispatch recheck: the row's own stop state is covered atomically
      // by the lease above; re-read the RELATED state (estimate lifecycle,
      // job completion, opt-outs) so a decision that landed while this tick
      // was working aborts BEFORE the provider call. This shrinks the
      // post-decision window to the duration of the provider call itself; a
      // decision landing DURING the provider call cannot be retracted
      // (providers do not support recall) - that residual window is audited
      // below when it produces a post-decision send.
      const [estStillOpen, freshContact] = await Promise.all([
        fu.templateCategory === "FOLLOW_UP" && fu.estimateId
          ? db.estimate.findFirst({
              where: {
                id: fu.estimateId,
                userId,
                status: { in: ["SENT", "FOLLOW_UP_DUE"] },
                jobCompletedAt: null,
              },
              select: { id: true },
            })
          : Promise.resolve({ id: "n/a" }),
        db.followUp.findUnique({
          where: { id: fu.id },
          select: {
            lead: { select: { optedOut: true, email: true } },
            customer: { select: { optedOut: true } },
          },
        }),
      ]);
      const contactStillOptedIn = freshContact
        ? !freshContact.lead?.optedOut && !freshContact.customer?.optedOut
        : false;
      if (!estStillOpen || !contactStillOptedIn || (pilot && (freshContact?.lead?.email !== pilot.sender || !pilotTimeAllowed(pilot, new Date())))) {
        await releaseLease();
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        await log(
          userId,
          "SKIPPED_STOPPED",
          `Delivery of draft "${fu.title}" aborted at the last step: a stop (acceptance, completion, reply or opt-out) landed after the initial checks. Nothing was sent.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
      // Handoff marker + atomic row-stop recheck in one write: flips
      // IN_FLIGHT -> HANDED_OFF only while the row is still OPEN with no
      // reply or owner stop. This is the LAST gate before the provider call,
      // so a stop that lands between the lease and this point still blocks
      // the dispatch entirely. The marker records that the provider call was
      // STARTED; it is NOT proof the provider accepted anything, and crash
      // recovery treats it as "possibly sent - never auto-resend".
      const handoff = await db.followUp.updateMany({
        where: {
          id: fu.id,
          status: "OPEN",
          deliveryOutcome: "IN_FLIGHT",
          // Generation fence: if a newer worker reclaimed this as a stale
          // lease, this stalled worker's stamp no longer matches and it is
          // fenced out here.
          dispatchStartedAt: leasedAt,
          repliedAt: null,
          stoppedReason: null,
        },
        data: { deliveryOutcome: "HANDED_OFF" },
      });
      if (handoff.count === 0) {
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        await log(
          userId,
          "SKIPPED_STOPPED",
          `Delivery of draft "${fu.title}" aborted at the handoff point: a stop (reply, owner stop or cancellation) landed after dispatch was leased, or this stalled worker was fenced out by a newer lease. Nothing was sent.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
      const draftContent = parseApprovedDraft(fu.notes, fu.title);
      // Replies go to reply+<token>@ so the inbound webhook can match them to
      // this exact follow-up and stop its sequence; every message carries the
      // contact's one-click unsubscribe link.
      const unsubTarget = fuCustomer
        ? { userId, contactType: "customer" as const, contactId: fu.customerId! }
        : fuLead
          ? { userId, contactType: "lead" as const, contactId: fu.leadId! }
          : null;
      // One stable provider idempotency key per draft (Resend dedupes
      // retries with the same key and payload for 24h), so even a reviewed,
      // manual replay of this dispatch cannot create a second message.
      const sent = await sendEmailWithId({
        to: recipientEmail,
        subject: draftContent.subject,
        body: draftContent.body,
        replyTo: replyAddress || undefined,
        unsubscribeUrl: unsubTarget ? generateUnsubscribeUrl(unsubTarget) : undefined,
        idempotencyKey: `followup/${fu.id}`,
      });
      if (!sent.ok) {
        if (sent.outcome === "UNKNOWN") {
          // Uncertain send status: the provider may or may not have accepted
          // the message. NEVER resend automatically. The draft stays handed
          // off - future ticks skip HANDED_OFF rows - and the daily cap claim
          // intentionally stands (a send may have occurred). The owner
          // reviews and reconciles; a manual same-key replay is safe because
          // the provider dedupes the idempotency key.
          await log(
            userId,
            "UNKNOWN_OUTCOME",
            `ATTENTION: delivery of draft "${fu.title}" was handed to the email provider, but the result is unknown (${sent.errorClass ?? "unspecified failure"}). The message may or may not have been sent. It will NOT be resent automatically - review in the activity log and reconcile manually (provider idempotency key: followup/${fu.id}).`,
            { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
          );
          continue;
        }
        // Definitive pre-acceptance rejection: provably never dispatched, so
        // releasing the draft for a future retry cannot duplicate a send.
        await releaseLease();
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        await log(
          userId,
          "SEND_FAILED",
          `Email delivery failed for approved draft "${fu.title}" before the provider accepted it (${sent.errorClass ?? "rejected"}). It stays open for the next run.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
      const claimed = await db.followUp.updateMany({
        where: {
          id: fu.id,
          status: "OPEN",
          deliveryOutcome: "HANDED_OFF",
          // Generation fence, as at the handoff.
          dispatchStartedAt: leasedAt,
          // Atomic last-second stop: a reply/owner-stop that committed while
          // the provider call was in flight must still block this claim.
          repliedAt: null,
          stoppedReason: null,
        },
        data: {
          status: "COMPLETED",
          completedAt: now,
          deliveryOutcome: "EMAIL",
          providerEmailId: sent.providerId,
          deliveredEmail: recipientEmail.trim().toLowerCase(),
          deliveredAt: now,
        },
      });
      if (claimed.count === 0) {
        if (capClaimed) await refundDailyCapClaim(userId, currentDateInTz(now, tz));
        // A stop landed during the provider call: the email was dispatched
        // and cannot be retracted. Record it loudly - with the provider's
        // accepted-message id, so the send audit is never lost - and stamp
        // the stopped row itself with what actually happened.
        await db.followUp.updateMany({
          where: { id: fu.id },
          data: { deliveryOutcome: "EMAIL", deliveredAt: now, providerEmailId: sent.providerId, deliveredEmail: recipientEmail.trim().toLowerCase() },
        });
        await log(
          userId,
          "POST_DECISION_SEND",
          `WARNING: draft "${fu.title}" was dispatched to the email provider (provider id: ${sent.providerId ?? "unknown"}), but a stop (acceptance, completion, reply or opt-out) landed during the send. The message may have reached the contact after the decision.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
      await log(
        userId,
        "REAL_SEND",
        `Provider accepted follow-up draft "${fu.title}" (provider id: ${sent.providerId ?? "unknown"}).`,
        { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
      );
      res.realSends++;
      continue;
    }
    // TEST HOOK (private staging only, active only with
    // AUTOMATION_TEST_HOOKS=1): pause one named draft at the dispatch point
    // so tests can land a decision mid-flight and verify the atomic claim
    // refuses it. Models the real-mode provider call, which sits between the
    // pre-dispatch recheck and the post-dispatch claim.
    if (process.env.AUTOMATION_TEST_HOOKS === "1" && process.env.NODE_ENV !== "production") {
      try {
        const pauseId = readFileSync("/tmp/p1-pause-claim", "utf8").trim();
        if (pauseId === fu.id) {
          writeFileSync("/tmp/p1-pause-entered", fu.id);
          await new Promise((r) => setTimeout(r, 3000));
        }
      } catch { /* no hook file - normal operation */ }
    }
    if (settings.dailySendCap != null) {
      // Atomic cap enforcement: the slot claim and the draft completion commit
      // in one transaction, keyed on the account-timezone calendar day. If the
      // cap row is at the limit the conditional increment returns nothing; if
      // a parallel worker wins the draft claim the whole transaction rolls
      // back so no slot is consumed. The cap can never be exceeded.
      const day = currentDateInTz(now, tz);
      const cap = settings.dailySendCap;
      let outcome: "SENT" | "LIMIT" | "LOST";
      try {
        outcome = await db.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<{ count: number }[]>`
            INSERT INTO "DailySendCounter" ("userId", "day", "count")
            VALUES (${userId}, ${day}, 1)
            ON CONFLICT ("userId", "day")
            DO UPDATE SET "count" = "DailySendCounter"."count" + 1
            WHERE "DailySendCounter"."count" < ${cap}
            RETURNING "count"`;
          if (rows.length === 0) return "LIMIT";
          const upd = await tx.followUp.updateMany({
            where: {
          id: fu.id,
          status: "OPEN",
          // Atomic last-second stop: a reply/owner-stop that committed after
          // the pre-delivery SELECT must still block this claim.
          repliedAt: null,
          stoppedReason: null,
          // Automatic mode: unapproved automation drafts are claimable; manual
          // mode still requires the owner's approval stamp for exactly-once.
          ...(autoMode && fu.id.startsWith("draftfu_")
            ? {}
            : { approvedAt: { not: null } }),
        },
            data: {
              status: "COMPLETED",
              completedAt: now,
              deliveryOutcome: "SIMULATED",
              deliveredAt: now,
            },
          });
          if (upd.count === 0) throw new Error("LOST_RACE");
          return "SENT";
        });
      } catch (err) {
        if (err instanceof Error && err.message === "LOST_RACE") continue;
        throw err;
      }
      if (outcome === "LIMIT") {
        await log(
          userId,
          "LIMIT_REACHED",
          `Draft "${fu.title}" is approved and due, but the daily delivery limit (${settings.dailySendCap}) is reached. It waits for the next day. Nothing was sent.`,
          { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
        );
        continue;
      }
      await log(
        userId,
        "SIMULATED_SEND",
        `Simulated delivery of approved draft "${fu.title}". No real message was delivered.`,
        { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
      );
      res.simulatedSends++;
      continue;
    }
    const claimed = await db.followUp.updateMany({
      where: {
          id: fu.id,
          status: "OPEN",
          // Atomic last-second stop: a reply/owner-stop that committed after
          // the pre-delivery SELECT must still block this claim (same guard
          // as the capped and real-send claims).
          repliedAt: null,
          stoppedReason: null,
          // Automatic mode: unapproved automation drafts are claimable; manual
          // mode still requires the owner's approval stamp for exactly-once.
          ...(autoMode && fu.id.startsWith("draftfu_")
            ? {}
            : { approvedAt: { not: null } }),
        },
      data: {
        status: "COMPLETED",
        completedAt: now,
        deliveryOutcome: "SIMULATED",
        deliveredAt: now,
      },
    });
    if (claimed.count === 0) {
      // Lost the race: a parallel worker already delivered, cancelled, or
      // de-approved this draft. Exactly-once simulated effect is preserved.
      continue;
    }
    await log(
      userId,
      "SIMULATED_SEND",
      `Simulated delivery of approved draft "${fu.title}". No real message was delivered.`,
      { followUpId: fu.id, estimateId: fu.estimateId, leadId: fu.leadId }
    );
    res.simulatedSends++;
  }

  if (pilot) return res; // no ordinary review/reactivation activities
  // ── Stage 6 (staging, drafts only - approval required, nothing sends) ──

  // Review requests: for ACCEPTED estimates past the configured delay,
  // create one labeled review-request draft. Idempotent via deterministic id.
  // Trigger: the brief specifies "after a job is completed", but WorkHelm has
  // no job-completion state. Default "manual": review drafts are created only
  // through the owner-initiated endpoint. "on_estimate_accepted" is an
  // EXPERIMENTAL proxy - an accepted estimate is not a completed job.
  if (settings.reviewRequestsEnabled && settings.reviewRequestTrigger === "on_estimate_accepted") {
    const accepted = await db.estimate.findMany({
      where: { userId, status: "ACCEPTED" },
      include: {
        lead: { select: { id: true, firstName: true, optedOut: true } },
        customer: { select: { id: true, name: true, optedOut: true } },
      },
    });
    const customReviewTemplate = await db.messageTemplate.findFirst({
      where: { userId, category: "REVIEW_REQUEST", enabled: true },
      orderBy: { updatedAt: "desc" },
      select: { subject: true, body: true },
    });
    for (const est of accepted) {
      const dueAt = addCalendarDays(est.createdAt, settings.reviewRequestDelayDays, tz);
      if (dueAt > now) continue;
      const r = await createReviewRequestDraft(userId, est.id, customReviewTemplate, "on_estimate_accepted proxy");
      if (r.created) res.draftsCreated++;
    }
  }

  // Reactivation (default off): for stale actionable leads with no OPEN
  // follow-up, create one labeled reactivation draft. Idempotent per lead.
  if (settings.reactivationEnabled) {
    const cutoff = new Date(now.getTime() - settings.reactivationAfterDays * 86400000);
    const stale = await db.lead.findMany({
      where: {
        userId,
        status: { in: ["NEW", "CONTACTED", "FOLLOW_UP"] },
        optedOut: false,
        createdAt: { lt: cutoff },
        followUps: { none: { status: "OPEN" } },
      },
      select: { id: true, firstName: true, lastName: true, serviceRequested: true },
    });
    for (const lead of stale) {
      const draftId = `draftfu_react_${lead.id}`;
      const existing = await db.followUp.findUnique({ where: { id: draftId } });
      if (existing) continue;
      const dueAt = new Date(now);
      dueAt.setHours(23, 59, 59, 999);
      const body = `Hi ${lead.firstName}, this is ${businessName} checking in about your ${lead.serviceRequested ?? "service request"}. Still need a hand? We are happy to help - just reply here.`;
      try {
        await db.followUp.create({
          data: {
            id: draftId,
            userId,
            title: `[DRAFT] Reactivation: ${lead.firstName} ${lead.lastName ?? ""}`.trim(),
            dueAt,
            leadId: lead.id,
            templateCategory: "REACTIVATION",
            status: "OPEN",
            notes: `[TEMPLATE DRAFT - NO AI - review before sending]\n\n${body}`,
          },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          continue;
        }
        throw err;
      }
      await log(
        userId,
        "DRAFT_CREATED",
        `Created reactivation draft for stale lead ${lead.firstName} ${lead.lastName ?? ""}. Awaiting review.`,
        { followUpId: draftId, leadId: lead.id }
      );
      res.draftsCreated++;
    }
  }
  await recordUsage(userId, tz, {
    draftsCreated: res.draftsCreated,
    simulatedSends: res.simulatedSends,
  });
  // Held-for-review accounting: drafts whose provider outcome is uncertain.
  // They are never reclaimed or resent automatically - only surfaced.
  res.heldUnknown = await db.followUp.count({
    where: { userId, deliveryOutcome: "HANDED_OFF" },
  });
  return res;
}


export type ReviewDraftResult =
  | { created: true; followUpId: string }
  | { created: false; reason: "not_found" | "not_accepted" | "opted_out" | "exists" };

// Create the single labeled review-request draft for one estimate. Shared by
// the manual owner endpoint and the experimental on_estimate_accepted tick
// proxy. Idempotent via deterministic id; never sends anything.
export async function createReviewRequestDraft(
  userId: string,
  estimateId: string,
  customTemplate?: { subject: string | null; body: string } | null,
  via: string = "manual"
): Promise<ReviewDraftResult> {
  const est = await db.estimate.findFirst({
    where: { id: estimateId, userId },
    include: {
      lead: { select: { id: true, firstName: true, optedOut: true } },
      customer: { select: { id: true, name: true, optedOut: true } },
    },
  });
  if (!est) return { created: false, reason: "not_found" };
  if (est.status !== "ACCEPTED") return { created: false, reason: "not_accepted" };
  if (est.lead?.optedOut || est.customer?.optedOut) return { created: false, reason: "opted_out" };
  const draftId = `draftfu_rev_${est.id}`;
  const existing = await db.followUp.findUnique({ where: { id: draftId } });
  if (existing) return { created: false, reason: "exists" };
  const user = await db.user.findUnique({ where: { id: userId } });
  const businessName = user?.businessName ?? user?.name ?? "";
  const reviewLink = user?.reviewLink ?? null;
  if (customTemplate === undefined) {
    customTemplate = await db.messageTemplate.findFirst({
      where: { userId, category: "REVIEW_REQUEST", enabled: true },
      orderBy: { updatedAt: "desc" },
      select: { subject: true, body: true },
    });
  }
  const contactFirstName =
    est.lead?.firstName ?? est.customer?.name?.split(" ")[0] ?? "there";
  const fill = (s: string) =>
    s.replaceAll("{{customer_name}}", contactFirstName)
     .replaceAll("{{business}}", businessName)
     .replaceAll("{{service}}", est.title)
     .replaceAll("{{review_link}}", reviewLink ?? "");
  const subject = fill(
    customTemplate?.subject ?? `How did we do, ${contactFirstName}?`
  );
  // The brief requires including the business's review link. When the owner
  // has saved one in Settings it goes in the draft; otherwise the draft asks
  // the customer to reply so the owner can send it - never a fabricated link.
  const defaultBody = reviewLink
    ? `Hi ${contactFirstName}, thank you for choosing ${businessName} for ${est.title}. If you have a minute, a quick review helps us a lot: ${reviewLink}`
    : `Hi ${contactFirstName}, thank you for choosing ${businessName} for ${est.title}. If you have a minute, a quick review helps us a lot - just reply to this message and we will send the link.`;
  const body = fill(customTemplate?.body ?? defaultBody);
  const dueAt = new Date();
  dueAt.setHours(23, 59, 59, 999);
  try {
    await db.followUp.create({
      data: {
        id: draftId,
        userId,
        title: `[DRAFT] Review request: ${est.title}`,
        dueAt,
        leadId: est.leadId,
        customerId: est.customerId,
        estimateId: est.id,
        templateCategory: "REVIEW_REQUEST",
        status: "OPEN",
        notes: `[TEMPLATE DRAFT - NO AI - review before sending]\n\nSubject: ${subject}\n\n${body}`,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return { created: false, reason: "exists" };
    }
    throw err;
  }
  await log(
    userId,
    "DRAFT_CREATED",
    `Created review-request draft for estimate "${est.title}" (${via}). Awaiting review.`,
    { followUpId: draftId, estimateId: est.id, leadId: est.leadId }
  );
  return { created: true, followUpId: draftId };
}
