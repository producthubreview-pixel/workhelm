import { pilotTimeAllowed, readPilotFence } from "@/lib/pilot-fence";
import { randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { isOutboundEmailEnabled, sendEmailWithId } from "@/lib/email";

// Well below the provider's 24-hour idempotency window, starting BEFORE the
// first attempt. Pending must be persisted before the first request leaves.
export const FORWARD_RETRY_MS = 12 * 60 * 60 * 1000;
const LEASE_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 6;

type AuditFields = Pick<Prisma.InboundReplyForwardUncheckedCreateInput,
  "id" | "userId" | "followUpId" | "estimateId" | "leadId" | "cancelledCount">;

export function forwardAudit(row: AuditFields, state: string) {
  const outcomes: Record<string, string> = {
    PENDING: "Contractor forwarding queued.",
    OFF: "Forwarding was disabled or no contractor email was configured.",
    SENT: "The reply was forwarded to the contractor.",
    REJECTED: "Forwarding was rejected; check the receiving provider's inbox.",
    HELD: "Forwarding was stopped or could not be confirmed; check the receiving provider's inbox. Nothing else will be sent automatically.",
  };
  return {
    id: `reply_${row.id}_${state}`,
    userId: row.userId, followUpId: row.followUpId,
    estimateId: row.estimateId, leadId: row.leadId,
    kind: "REPLY_RECEIVED",
    detail: `The customer replied. This related sequence stopped (${row.cancelledCount} pending step(s) cancelled). ${outcomes[state]}`,
  };
}

export function canForwardInbound() {
  return process.env.FOLLOWUP_REAL_EMAIL_ENABLED === "true" && isOutboundEmailEnabled();
}

async function finish(id: string, claimToken: string, state: string, providerId: string | null = null) {
  return db.$transaction(async tx => {
    const changed = await tx.inboundReplyForward.updateMany({
      where: { id, claimToken, state: "PENDING" },
      data: { state, providerId, claimToken: null, leaseUntil: null, recipient: null, subject: null, body: null },
    });
    if (changed.count !== 1) return null;
    const row = await tx.inboundReplyForward.findUniqueOrThrow({ where: { id } });
    await tx.activityLog.create({ data: forwardAudit(row, state) });
    return row;
  });
}

export async function forwardInboundReply(id: string, now: () => Date = () => new Date()) {
  const row = await db.inboundReplyForward.findUnique({ where: { id } });
  if (!row) return { retry: false, forwarded: false, missing: true };
  if (row.state !== "PENDING") return { retry: false, forwarded: row.state === "SENT" };
  const pilot = readPilotFence();
  if (pilot === false || (pilot && (row.userId !== pilot.userId || row.followUpId !== pilot.sendId ||
      row.estimateId !== pilot.estimateId || row.recipient !== pilot.owner))) return { retry: false, forwarded: false };
  const start = now();
  const claimToken = randomUUID();
  const claim = await db.inboundReplyForward.updateMany({
    where: { id, state: "PENDING", OR: [{ leaseUntil: null }, { leaseUntil: { lte: start } }] },
    data: { claimToken, leaseUntil: new Date(start.getTime() + LEASE_MS) },
  });
  if (claim.count !== 1) return { retry: true, forwarded: false };
  const current = await db.inboundReplyForward.findUniqueOrThrow({ where: { id } });
  const owner = await db.user.findUnique({ where: { id: current.userId }, select: { email: true } });
  if ((pilot && !pilotTimeAllowed(pilot, now())) || !canForwardInbound() || !current.recipient || current.recipient !== owner?.email || !current.subject || current.body == null ||
      current.attempts >= MAX_ATTEMPTS || current.deadline <= now()) {
    return { retry: !(await finish(id, claimToken, "HELD")), forwarded: false };
  }
  const armedAt = now();
  const armed = await db.inboundReplyForward.updateMany({
    where: { id, state: "PENDING", claimToken, leaseUntil: { gt: armedAt }, deadline: { gt: armedAt } },
    data: { attempts: { increment: 1 } },
  });
  if (armed.count !== 1) return { retry: true, forwarded: false };
  const result = await sendEmailWithId({
    to: current.recipient, subject: current.subject, body: current.body,
    idempotencyKey: `inbound-reply/${id}`,
  });
  if (result.ok) return { retry: !(await finish(id, claimToken, "SENT", result.providerId)), forwarded: true };
  // A rejection after an earlier unknown cannot prove the earlier one failed.
  if (result.outcome === "DEFINITIVE_FAILURE") {
    return { retry: !(await finish(id, claimToken, current.attempts === 0 ? "REJECTED" : "HELD")), forwarded: false };
  }
  if (current.attempts + 1 >= MAX_ATTEMPTS || current.deadline <= now()) {
    return { retry: !(await finish(id, claimToken, "HELD")), forwarded: false };
  }
  // Leave the claim until lease expiration so concurrent retry deliveries
  // cannot immediately repeat an uncertain attempt. Provider retry resumes it.
  return { retry: true, forwarded: false };
}

// Remove payloads even if the receiving provider never retries again. The
// normal scheduler does not send these; it only closes expired records.
export async function purgeExpiredInboundReplies(now = new Date()) {
  const expired = await db.inboundReplyForward.findMany({
    where: { state: "PENDING", deadline: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
    select: { id: true }, take: 100, orderBy: { deadline: "asc" },
  });
  for (const { id } of expired) {
    const token = randomUUID();
    const claim = await db.inboundReplyForward.updateMany({
      where: { id, state: "PENDING", deadline: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
      data: { claimToken: token, leaseUntil: new Date(now.getTime() + LEASE_MS) },
    });
    if (claim.count === 1) await finish(id, token, "HELD");
  }
}
