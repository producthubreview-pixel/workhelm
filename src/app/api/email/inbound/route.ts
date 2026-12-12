import { pilotFixture, pilotTimeAllowed, readPilotFence } from "@/lib/pilot-fence";
// Reply handling supports a dedicated receiving-only Resend account or a
// Postmark inbox. Legacy signed events remain opt-in on a separate secret.
// A verified isolated reply transaction stops one sequence and persists a
// deduplicated forward receipt before provider I/O.

import { NextRequest, NextResponse } from "next/server";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { sendEmail, isOutboundEmailEnabled } from "@/lib/email";
import { canForwardInbound, FORWARD_RETRY_MS, forwardAudit, forwardInboundReply } from "@/lib/inbound-reply-forward";

import { parsePostmarkReply, postmarkReplyConfig, readBoundedText, verifyPostmarkSecret } from "@/lib/postmark-reply";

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
async function fetchReceivedBody(emailId: unknown, key: string | undefined): Promise<string | null> {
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
  const pilot = readPilotFence();
  const isolatedKey = process.env.RESEND_INBOUND_API_KEY?.trim();
  const isolatedSecret = process.env.RESEND_INBOUND_WEBHOOK_SECRET?.trim();
  const provider = process.env.INBOUND_REPLY_PROVIDER;
  if (provider && provider !== "postmark" && provider !== "resend") {
    return NextResponse.json({ disabled: true }, { status: 503 });
  }
  const postmark = provider === "postmark";
  const isolated = postmark || provider === "resend" || !!(isolatedKey || isolatedSecret);
  const secret = isolated ? isolatedSecret : process.env.RESEND_WEBHOOK_SECRET;
  const domain = process.env.INBOUND_REPLY_DOMAIN?.trim().toLowerCase();
  const allowedUsers = new Set((process.env.INBOUND_REPLY_TEST_USER_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  if (pilot === false || (pilot && (provider !== "resend" || allowedUsers.size !== 1 || !allowedUsers.has(pilot.userId)))) {
    return NextResponse.json({ disabled: true }, { status: 503 });
  }
  const postmarkConfig = postmark ? postmarkReplyConfig() : null;
  if (isolated && (!allowedUsers.size || (postmark ? !postmarkConfig : (!isolatedKey || !isolatedSecret || !domain)))) {
    return NextResponse.json({ disabled: true, message: "Isolated inbound email is not fully configured." }, { status: 503 });
  }
  if (!postmark && !secret) {
    return NextResponse.json({ disabled: true, message: "Inbound email webhook is not configured." }, { status: 503 });
  }
  let event: { type?: string; data?: Record<string, unknown> };
  let svixId = "";
  let postmarkToken: string | undefined;
  if (postmark && postmarkConfig) {
    if (!verifyPostmarkSecret(req.headers.get("authorization"), postmarkConfig.secret)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const raw = await readBoundedText(req, 4 * 1024 * 1024);
    if (raw === null) return NextResponse.json({ error: "Payload limit exceeded" }, { status: 413 });
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
    const reply = parsePostmarkReply(payload, postmarkConfig.mailbox);
    if (!reply) return NextResponse.json({ ok: true, matched: false });
    postmarkToken = reply.token;
    event = { type: "email.received", data: { from: reply.from, subject: reply.subject, email_id: reply.id, text: reply.text } };
  } else {
    const rawBody = await readBoundedText(req, 64 * 1024);
    if (rawBody === null) return NextResponse.json({ error: "Payload limit exceeded" }, { status: 413 });
    svixId = req.headers.get("svix-id") ?? "";
    const svixTimestamp = req.headers.get("svix-timestamp") ?? "";
    const svixSignature = req.headers.get("svix-signature") ?? "";
    if (!svixId || !svixTimestamp || !svixSignature) {
      return NextResponse.json({ error: "Missing signature headers" }, { status: 401 });
    }
    const ts = parseInt(svixTimestamp, 10);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
      return NextResponse.json({ error: "Stale or invalid timestamp" }, { status: 401 });
    }
    if (!secret || !verifySvix(secret, svixId, svixTimestamp, rawBody, svixSignature)) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    try { event = JSON.parse(rawBody); } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      return NextResponse.json({ error: "Invalid event" }, { status: 400 });
    }
  }
  const type = event.type ?? "";
  const data = (event.data ?? {}) as Record<string, unknown>;

  if (isolated && type !== "email.received") {
    return NextResponse.json({ ok: true, ignored: type || "unknown" });
  }

  // Separate transport retries (Svix event ID) from repeat webhook events for
  // the same received email. Never collapse two distinct customer emails.
  async function claimInbox(id: string) {
    const dedupeId = `log_inbound_${id}`.slice(0, 191);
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
        return false;
      }
      throw err;
    }
    return true;
  }

  if (!isolated && !(await claimInbox(svixId))) {
    return NextResponse.json({ ok: true, duplicate: true });
  }

  if (type === "email.received") {
    const toAll = [...addressList(data.to), ...addressList(data.cc)].join(" ");
    const matches = isolated
      ? [...new Set(addressList(data.to).concat(addressList(data.cc)).flatMap((value) => {
          const address = (value.match(/<([^<>]+)>\s*$/)?.[1] ?? value).trim();
          const match = /^reply\+([A-Za-z0-9_-]{8,24})@([a-z0-9.-]+)$/i.exec(address);
          return match && match[2].toLowerCase() === domain ? [match[1]] : [];
        }))]
      : [];
    const token = postmark ? postmarkToken : isolated ? (matches.length === 1 ? matches[0] : undefined) : REPLY_TOKEN_RE.exec(toAll)?.[1];
    const from = typeof data.from === "string" ? data.from : "unknown sender";
    const subject = typeof data.subject === "string" ? data.subject : "(no subject)";
    if (!token) {
      if (isolated) return NextResponse.json({ ok: true, matched: false });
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
      where: { replyToken: token },
      select: {
        id: true, userId: true, estimateId: true, leadId: true, customerId: true, sequence: true, title: true,
        deliveryOutcome: true, deliveredEmail: true,
        lead: { select: { email: true } },
        customer: { select: { email: true } },
      },
    });
    if (!followUp || (isolated && (!allowedUsers.has(followUp.userId) || followUp.deliveryOutcome !== "EMAIL" || !followUp.deliveredEmail))) {
      if (isolated) return NextResponse.json({ ok: true, matched: false });
      await db.activityLog.create({
        data: {
          userId: "system",
          kind: "REPLY_UNMATCHED",
          detail: `Inbound reply token matched no follow-up (subject: "${subject.slice(0, 120)}"). Nothing was stopped or forwarded.`,
        },
      });
      return NextResponse.json({ ok: true, matched: false });
    }

    if (pilot && (!pilotTimeAllowed(pilot, new Date()) || !pilotFixture(pilot, followUp) || followUp.deliveredEmail !== pilot.sender)) {
      return NextResponse.json({ ok: true, matched: false });
    }
    // Sender check: the reply token proves the sender saw a delivered email,
    // but tokens can travel with forwarded mail. The sender's address must
    // match the contact the follow-up was for; a mismatch stops nothing and
    // forwards nothing - it is logged for the contractor to review instead.
    const fromAddr = (/[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(from)?.[0] ?? "").toLowerCase();
    const contactEmail = (followUp.customer?.email ?? followUp.lead?.email ?? "").toLowerCase();
    if (!fromAddr || !contactEmail || fromAddr !== contactEmail || (isolated && fromAddr !== followUp.deliveredEmail?.toLowerCase())) {
      if (isolated) return NextResponse.json({ ok: true, matched: false });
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

    const emailId = data.email_id;
    if (isolated && (typeof emailId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(emailId))) {
      return NextResponse.json({ ok: true, matched: false });
    }
    const inboundEventKey = isolated
      ? createHash("sha256").update(`${postmark ? `postmark:${postmarkConfig?.mailbox}` : `resend:${domain}`}:${emailId}`).digest("hex")
      : undefined;
    async function resume(id: string, duplicate: boolean) {
      const receipt = await db.inboundReplyForward.findUnique({ where: { id }, select: { userId: true, followUpId: true } });
      if (!receipt || receipt.userId !== followUp?.userId || receipt.followUpId !== followUp?.id) {
        return NextResponse.json({ ok: true, matched: false });
      }
      const dispatch = await forwardInboundReply(id);
      return NextResponse.json(
        { ok: !dispatch.retry, matched: true, ...(duplicate ? { duplicate: true } : {}), forwarded: dispatch.forwarded },
        { status: dispatch.retry ? 503 : 200 },
      );
    }
    if (inboundEventKey && await db.inboundReplyForward.findUnique({ where: { id: inboundEventKey }, select: { id: true } })) {
      return resume(inboundEventKey, true);
    }
    const fetched = !postmark && (isolated || typeof data.text !== "string")
      ? await fetchReceivedBody(emailId, isolated ? isolatedKey : process.env.RESEND_API_KEY)
      : null;
    if (isolated && !postmark && !fetched) {
      return NextResponse.json({ ok: false, reason: "inbound_content_unavailable" }, { status: 503 });
    }
    const text = fetched ?? (typeof data.text === "string" ? data.text : typeof data.html === "string" ? "(HTML-only message)" : "(no body)");
    const now = new Date();
    const matched = followUp;
    const isEstimateSeq = matched.sequence ? matched.sequence === "ESTIMATE" : !!matched.estimateId;
    if (isolated && (isEstimateSeq ? !matched.estimateId : !matched.leadId)) {
      return NextResponse.json({ ok: true, matched: false });
    }
    async function stopSequence(client: Pick<typeof db, "followUp">) {
      // Stamp the matched row (idempotent). Delivery history is preserved: a
      // row that already went out keeps COMPLETED; only a still-pending row is
      // cancelled by the reply, so it can never sit in the send queue.
      await client.followUp.updateMany({
        where: { id: matched.id, repliedAt: null },
        data: { repliedAt: now, stoppedReason: "REPLIED" },
      });
      await client.followUp.updateMany({
        where: { id: matched.id, status: "OPEN" },
        data: { status: "CANCELLED", approvedAt: null },
      });
      return client.followUp.updateMany({
        where: {
          userId: matched.userId,
          status: "OPEN",
          id: pilot ? pilot.pendingId : { not: matched.id },
          ...(isEstimateSeq
            ? { estimateId: matched.estimateId, ...(pilot ? { leadId: pilot.leadId, customerId: null, sequence: "ESTIMATE" as const } : {}) }
            : { leadId: matched.leadId, estimateId: null }),
        },
        data: {
          status: "CANCELLED",
          approvedAt: null,
          stoppedReason: "REPLIED",
        },
      });
    }
    if (inboundEventKey) {
      const existing = await db.user.findUnique({ where: { id: followUp.userId }, select: { email: true } });
      if (pilot && existing?.email !== pilot.owner) return NextResponse.json({ ok: true, matched: false });
      const recipient = canForwardInbound() ? existing?.email ?? null : null;
      let cancelledCount = 0;
      try {
        await db.$transaction(async (tx) => {
          if (pilot) {
            // Serialize distinct provider events for this one fixture. Keep the
            // ordinary per-event idempotency behavior outside the pilot.
            await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${pilot.sendId}, 0))`;
            if (await tx.inboundReplyForward.findFirst({ where: { userId: pilot.userId, followUpId: pilot.sendId }, select: { id: true } })) return;
          }
          const row = await tx.inboundReplyForward.create({ data: {
            id: inboundEventKey, userId: followUp.userId, followUpId: followUp.id,
            estimateId: followUp.estimateId, leadId: followUp.leadId, cancelledCount: 0,
            recipient, state: recipient ? "PENDING" : "OFF",
            subject: recipient ? `Customer reply: ${subject.slice(0, 300).replace(/[\r\n]/g, " ")}` : null,
            body: recipient ? `From: ${fromAddr}\n\n${text.slice(0, 30000)}` : null,
            deadline: new Date(now.getTime() + FORWARD_RETRY_MS),
          } });
          const cancelled = await stopSequence(tx);
          cancelledCount = cancelled.count;
          await tx.inboundReplyForward.update({ where: { id: row.id }, data: { cancelledCount } });
          await tx.activityLog.create({ data: forwardAudit({ ...row, cancelledCount }, row.state) });
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002" &&
            await db.inboundReplyForward.findUnique({ where: { id: inboundEventKey }, select: { id: true } })) {
          return resume(inboundEventKey, true);
        }
        throw err;
      }
      if (pilot && !await db.inboundReplyForward.findUnique({ where: { id: inboundEventKey }, select: { id: true } })) {
        return NextResponse.json({ ok: true, matched: true, duplicate: true, forwarded: false });
      }
      const dispatch = await forwardInboundReply(inboundEventKey);
      return NextResponse.json({ ok: !dispatch.retry, matched: true, cancelled: cancelledCount, forwarded: dispatch.forwarded },
        { status: dispatch.retry ? 503 : 200 });
    }
    const cancelled = await stopSequence(db);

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
