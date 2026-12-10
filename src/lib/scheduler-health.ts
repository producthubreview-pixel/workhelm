// Scheduler runs every 15 minutes; three missed runs (45 min) counts as stale.
export const SCHEDULER_STALE_MINUTES = 120;

export function schedulerHealth(lastFinishedAt: Date | null, now: Date): { ok: boolean; ageMinutes: number | null } {
  if (!lastFinishedAt) return { ok: false, ageMinutes: null };
  const ageMinutes = Math.floor((now.getTime() - lastFinishedAt.getTime()) / 60000);
  return { ok: ageMinutes <= SCHEDULER_STALE_MINUTES, ageMinutes };
}
