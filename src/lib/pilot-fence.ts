export type PilotFence = {
  userId: string; estimateId: string; leadId: string;
  sendId: string; pendingId: string; sender: string; owner: string;
  until: number;
};

// An explicitly present but incomplete config must not fall through to the
// normal tenant-wide code. Never use this variable for ordinary operation.
// This is a temporary pilot build: Production remains closed even if the
// pilot variable is absent. A future scheduler needs a separately reviewed build.
export function readPilotFence(raw = process.env.WORKHELM_PRODUCTION_PILOT): PilotFence | false | null {
  if (raw === undefined) return process.env.VERCEL_ENV === "production" ? false : null;
  try {
    const v = JSON.parse(raw);
    if (typeof v !== "object" || v === null || Array.isArray(v) || Object.keys(v).length !== 8) return false;
    const keys = ["userId", "estimateId", "leadId", "sendId", "pendingId"] as const;
    if (!keys.every(k => typeof v[k] === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(v[k]))) return false;
    if (new Set(keys.map(k => v[k])).size !== keys.length) return false;
    for (const k of ["sender", "owner"] as const) {
      if (typeof v[k] !== "string" || !/^[a-z0-9._+\-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(v[k])) return false;
    }
    if (v.sender === v.owner || typeof v.until !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v.until)) return false;
    const until = Date.parse(v.until);
    if (!Number.isFinite(until) || new Date(until).toISOString().replace(".000Z", "Z") !== v.until) return false;
    return { userId:v.userId, estimateId:v.estimateId, leadId:v.leadId, sendId:v.sendId, pendingId:v.pendingId, sender:v.sender, owner:v.owner, until };
  } catch { return false; }
}

export function pilotTimeAllowed(p: PilotFence, now: Date) {
  if (now.getTime() >= p.until || p.until - now.getTime() > 8 * 3600_000) return false;
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(now));
  return hour >= 9 && hour < 17;
}

export function pilotFixture(p: PilotFence, row: {
  id: string; userId: string; estimateId: string | null; leadId: string | null;
  customerId: string | null; sequence: string | null;
}) {
  return row.id === p.sendId && row.userId === p.userId && row.estimateId === p.estimateId &&
    row.leadId === p.leadId && row.customerId === null && row.sequence === "ESTIMATE";
}
