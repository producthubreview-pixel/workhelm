// Inbound email webhook (Resend receiving), Phase 1.
//
// Handles three event families:
//   email.received   - a customer reply. Matched to one FollowUp row by the
//                      reply+<token>@ address; a match stamps repliedAt and
//                      stoppedReason REPLIED on that row and stops the whole
//                      sequence it belongs to (pending drafts cancelled), then
//                      forwards the message to the contractor. An unmatched
//                      message is logged only: with no reply token there is no
//                      safe way to attribute it to one contractor, so nothing
//                      is forwarded and nothing is stopped.
//   email.bounced /
//   email.complained - the contact is opted out, scoped to the single
//                      contractor account that has a delivered follow-up to
//                      that address. No match: logged only, no opt-out.
//
// Fail closed: without RESEND_WEBHOOK_SECRET the route refuses every request.
// Signature verification is svix (HMAC-SHA256 over id.timestamp.body) with a
// 5-minute timestamp tolerance. Events are deduped by svix-id so provider
// retries never double-stop or double-forward.

import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { sendEmail, isOutboundEmailEnabled } from "@/lib/email";

const REPLY_TOKEN_RE = /reply\+([A-Za-z0-9_-]{8,24})@/i;

function verifySvix(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
  signatureHeader: string
): boolean {
  const keyB64 = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  let key: Buffer;
  try {
    key = Buffer.from(keyB64, "base64");
  } catch {
    return false;
  }
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  const expectedBuf = Buffer.from(expected);
  for (const part of signatureHeader.split(" ")) {
    const [version, sig] = part.split(",");
    if (version !== "v1" || !sig) continue;
    const sigBuf = Buffer.from(sig);
    if (sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

// Resend's email.received webhook carries metadata only (no body). Fetch the
// body with the Receiving API. Never throws: on any failure the reply is still
// matched and the sequence still stops; only the forwarded text is reduced.
async function fetchReceivedBody(emailId: unknown): Promise<string | null> {
  const key = process.env.RESEND_API_KEY;
  if (typeof emailId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(emailId) || !key) return null;
  try {
    const res = await fetch(`https://api.resend.com/emails/receiving/${emailId}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { text?: unknown; html?: unknown };
    if (typeof j.text === "string" && j.text.trim()) return j.text;
    if (typeof j.html === "string" && j.html.trim()) {
      return j.html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();
    }
    return null;
  } catch {
    return null;
  }
}

function addressList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") return [v];
  return [];
}

export async function POST(req: NextRequest) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { disabled: true, message: "Inbound email webhook is not configured." },
      { status: 503 }
    );
  }
  const rawBody = await req.text();
  const svixId = req.headers.get("svix-id") ?? "";
  const svixTimestamp = req.headers.get("svix-timestamp") ?? "";
  const svixSignature = req.headers.get("svix-signature") ?? "";
  if (!svixId || !svixTimestamp || !svixSignature) {
    return NextResponse.json({ error: "Missing signature headers" }, { status: 401 });
  }
  const ts = parseInt(svixTimestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
    return NextResponse.json({ error: "Stale or invalid timestamp" }, { status: 401 });
  }
  if (!verifySvix(secret, svixId, svixTimestamp, rawBody, svixSignature)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: { type?: string; data?: Record<string, unknown> };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const type = event.type ?? "";
  const data = (event.data ?? {}) as Record<string, unknown>;

  // Dedupe by svix event id: provider retries return immediately.
  const dedupeId = `log_inbound_${svixId}`.slice(0, 191);
  try {
    await db.activityLog.create({
      data: {
        id: dedupeId,
        userId: "system",
        kind: "INBOUND_EVENT",
        detail: `Inbound email event ${type || "unknown"} received.`,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json({ ok: true, duplicate: true });
    }
    throw err;
  }

  if (type === "email.received") {
    const toAll = [...addressList(data.to), ...addressList(data.cc)].join(" ");
    const m = REPLY_TOKEN_RE.exec(toAll);
    const from = typeof data.from === "string" ? data.from : "unknown sender";
    const subject = typeof data.subject === "string" ? data.subject : "(no subject)";
    const fetched = typeof data.text === "string" ? null : await fetchReceivedBody(data.email_id);
    const text =
      typeof data.text === "string"
        ? data.text
        : fetched
          ? fetched
          : typeof data.html === "string"
            ? "(HTML-only message)"
            : "(no body)";

    if (!m) {
      await db.activityLog.create({
        data: {
          userId: "system",
          kind: "REPLY_UNMATCHED",
          detail: `Inbound email with no reply token (subject: "${subject.slice(0, 120)}"). Nothing was stopped or forwarded - it cannot be attributed to one contractor.`,
        },
      });
      return NextResponse.json({ ok: true, matched: false });
    }

    const followUp = await db.followUp.findUnique({
      where: { replyToken: m[1] },
      select: {
        id: true, userId: true, estimateId: true, leadId: true, sequence: true, title: true,
        lead: { select: { email: true } },
        customer: { select: { email: true } },
      },
    });
    if (!followUp) {
      await db.activityLog.create({
        data: {
          userId: "system",
          kind: "REPLY_UNMATCHED",
          detail: `Inbound reply token matched no follow-up (subject: "${subject.slice(0, 120)}"). Nothing was stopped or forwarded.`,
        },
      });
      return NextResponse.json({ ok: true, matched: false });
    }

    // Sender check: the reply token proves the sender saw a delivered email,
    // but tokens can travel with forwarded mail. The sender's address must
    // match the contact the follow-up was for; a mismatch stops nothing and
    // forwards nothing - it is logged for the contractor to review instead.
    const fromAddr = (/[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(from)?.[0] ?? "").toLowerCase();
    const contactEmail = (followUp.customer?.email ?? followUp.lead?.email ?? "").toLowerCase();
    if (!fromAddr || !contactEmail || fromAddr !== contactEmail) {
      await db.activityLog.create({
        data: {
          userId: followUp.userId,
          kind: "REPLY_SENDER_MISMATCH",
          detail: `An inbound email carried the reply address of "${followUp.title}" but came from a different sender. The sequence was NOT stopped and the message was NOT forwarded - review it in your email provider's inbound logs.`,
          followUpId: followUp.id,
          estimateId: followUp.estimateId,
          leadId: followUp.leadId,
        },
      });
      return NextResponse.json({ ok: true, matched: false, reason: "sender_mismatch" });
    }

    const now = new Date();
    // Stamp the matched row (idempotent). Delivery history is preserved: a
    // row that already went out keeps COMPLETED; only a still-pending row is
    // cancelled by the reply, so it can never sit in the send queue.
    await db.followUp.updateMany({
      where: { id: followUp.id, repliedAt: null },
      data: { repliedAt: now, stoppedReason: "REPLIED" },
    });
    await db.followUp.updateMany({
      where: { id: followUp.id, status: "OPEN" },
      data: { status: "CANCELLED", approvedAt: null },
    });
    const isEstimateSeq = followUp.sequence
      ? followUp.sequence === "ESTIMATE"
      : !!followUp.estimateId;
    const cancelled = await db.followUp.updateMany({
      where: {
        userId: followUp.userId,
        status: "OPEN",
        id: { not: followUp.id },
        ...(isEstimateSeq
          ? { estimateId: followUp.estimateId }
          : { leadId: followUp.leadId, estimateId: null }),
      },
      data: {
        status: "CANCELLED",
        approvedAt: null,
        stoppedReason: "REPLIED",
      },
    });

    // Forward the reply to the contractor. sendEmail is fail-closed to the
    // environment's test recipient, so this can never reach anyone else.
    const owner = await db.user.findUnique({
      where: { id: followUp.userId },
      select: { email: true },
    });
    let forwarded = false;
    if (owner?.email && process.env.FOLLOWUP_REAL_EMAIL_ENABLED === "true") {
      forwarded = await sendEmail({
        to: owner.email,
        subject: `Customer reply: ${subject}`,
        body: `From: ${from}\n\n${text}`,
      });
    }

    await db.activityLog.create({
      data: {
        userId: followUp.userId,
        kind: "REPLY_RECEIVED",
        detail: `A customer replied to "${followUp.title}" (from ${from}). The ${isEstimateSeq ? "estimate" : "lead"} follow-up sequence was stopped (${cancelled.count} pending step(s) cancelled).${
          (!isOutboundEmailEnabled() || process.env.FOLLOWUP_REAL_EMAIL_ENABLED !== "true")
            ? ` Forwarding is simulated in this build - no real email was sent to you. Reply text: "${(text || "").slice(0, 300)}"`
            : owner?.email
              ? forwarded
                ? " The reply was forwarded to your email."
                : " Forwarding to your email failed - see the original in your email provider's inbound logs."
              : ""
        }`,
        followUpId: followUp.id,
        estimateId: followUp.estimateId,
        leadId: followUp.leadId,
      },
    });
    return NextResponse.json({ ok: true, matched: true, cancelled: cancelled.count, forwarded });
  }

  if (type === "email.bounced" || type === "email.complained") {
    const providerEmailId = typeof data.email_id === "string" ? data.email_id : "";
    const recipients = addressList(data.to).concat(addressList(data.recipient)).map((address) => address.trim().toLowerCase());
    if (!providerEmailId || !recipients.length) {
      return NextResponse.json({ ok: true, matched: false, reason: "missing provider message id or recipient" });
    }
    // A matching address on another tenant is not evidence of a bounce there.
    const delivered = await db.followUp.findMany({
      where: { providerEmailId, deliveryOutcome: "EMAIL", deliveredEmail: { in: recipients } },
      select: { userId: true, deliveredEmail: true },
    });
    if (delivered.length === 0) {
      await db.activityLog.create({
        data: {
          userId: "system",
          kind: "INBOUND_UNMATCHED",
          detail: `A ${type} event for an address with no delivered follow-up was logged only.`,
        },
      });
      return NextResponse.json({ ok: true, matched: false });
    }
    const now = new Date();
    const source = type === "email.bounced" ? "bounce" : "complaint";
    for (const { userId, deliveredEmail: addr } of delivered) {
      if (!addr) continue;
      const leads = await db.lead.updateMany({
        where: { userId, email: addr },
        data: { optedOut: true, optedOutAt: now, optOutSource: source },
      });
      const customers = await db.customer.updateMany({
        where: { userId, email: addr },
        data: { optedOut: true, optedOutAt: now, optOutSource: source },
      });
      const cancelled = await db.followUp.updateMany({
        where: {
          userId,
          status: "OPEN",
          OR: [{ lead: { email: addr } }, { customer: { email: addr } }],
        },
        data: { status: "CANCELLED", approvedAt: null },
      });
      await db.activityLog.create({
        data: {
          userId,
          kind: type === "email.bounced" ? "BOUNCE_OPTOUT" : "COMPLAINT_OPTOUT",
          detail: `An email to one of your contacts ${type === "email.bounced" ? "bounced" : "was marked as spam"}. They were opted out automatically (${leads.count + customers.count} record(s), ${cancelled.count} pending follow-up(s) cancelled).`,
        },
      });
    }
    return NextResponse.json({ ok: true, matched: true, users: delivered.length });
  }

  // Other event types: accepted and ignored (already dedupe-logged above).
  return NextResponse.json({ ok: true, ignored: type || "unknown" });
}
