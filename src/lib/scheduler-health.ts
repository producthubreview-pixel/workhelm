// For hourly scheduling, allow 10 minutes after the next expected hour.
export const SCHEDULER_STALE_MINUTES = 70;

export function schedulerHealth(lastFinishedAt: Date | null, now: Date): { ok: boolean; ageMinutes: number | null } {
  if (!lastFinishedAt) return { ok: false, ageMinutes: null };
  const ageMinutes = Math.floor((now.getTime() - lastFinishedAt.getTime()) / 60000);
  return { ok: ageMinutes <= SCHEDULER_STALE_MINUTES, ageMinutes };
}
