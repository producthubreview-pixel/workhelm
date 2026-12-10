import { db } from "@/lib/db";

export interface FollowUpSummary {
  pending: number;
  sent: number;
  stopped: number;
  failed: number;
}

/**
 * Counts for automatic (sequence) follow-ups, one tenant only.
 * sent    = provider accepted a real email (not simulated or uncertain)
 * stopped = stoppedReason set and never delivered
 * failed  = still open, never delivered, with a SEND_FAILED/DRAFT_FAILED audit row
 * pending = still open, never delivered, not stopped, not failed
 * Each row lands in exactly one bucket.
 */
export async function getFollowUpSummary(userId: string): Promise<FollowUpSummary> {
  const rows = await db.followUp.findMany({
    where: { userId, sequence: { not: null } },
    select: { id: true, status: true, deliveryOutcome: true, stoppedReason: true },
  });
  const openUndelivered = rows.filter(
    (r) => !r.deliveryOutcome && !r.stoppedReason && (r.status === "OPEN" || r.status === "OVERDUE")
  );
  const failedIds = new Set<string>();
  if (openUndelivered.length) {
    const logs = await db.activityLog.findMany({
      where: {
        userId,
        kind: { in: ["SEND_FAILED", "DRAFT_FAILED"] },
        followUpId: { in: openUndelivered.map((r) => r.id) },
      },
      select: { followUpId: true },
    });
    for (const l of logs) if (l.followUpId) failedIds.add(l.followUpId);
  }
  const out: FollowUpSummary = { pending: 0, sent: 0, stopped: 0, failed: 0 };
  for (const r of rows) {
    if (r.deliveryOutcome === "EMAIL") out.sent++;
    else if (r.deliveryOutcome === "SIMULATED") continue;
    else if (r.deliveryOutcome === "HANDED_OFF") continue;
    else if (r.stoppedReason) out.stopped++;
    else if (r.status === "OPEN" || r.status === "OVERDUE") {
      if (failedIds.has(r.id)) out.failed++;
      else out.pending++;
    }
  }
  return out;
}
