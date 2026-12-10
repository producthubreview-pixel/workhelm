// Reporting period boundaries in the ACCOUNT's timezone (Intl-only, no new
// dependencies). Week = Monday-Sunday local; month = calendar month local.
// "This week" for a Chicago business must include Sunday 11pm Chicago even
// though that is already Monday in UTC - browser-local or UTC boundaries
// would mis-file records near midnight.

// Validate an IANA timezone; fall back to UTC for missing/invalid values so
// a bad stored timezone can never 500 a report or crash a tick.
export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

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
  // formatToParts drops sub-second precision; add it back or end-of-day
  // period edges drift ~1s late and swallow the first instant of the next
  // day (found by boundary fixture test).
  const ms = d.getTime() % 1000;
  return Date.UTC(+p.year, +p.month - 1, +p.day, hour, +p.minute, +p.second) + ms - d.getTime();
}

function localParts(d: Date, timeZone: string): { y: number; m: number; day: number; dow: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  });
  const p = Object.fromEntries(
    fmt.formatToParts(d).filter((x) => x.type !== "literal").map((x) => [x.type, x.value])
  );
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { y: +p.year, m: +p.month, day: +p.day, dow };
}

// UTC instant of local wall-clock midnight (or 23:59:59.999) for the given
// local calendar date, with iterative offset refinement (DST-safe).
function localEdgeUtc(y: number, m: number, day: number, timeZone: string, endOfDay: boolean): Date {
  const naive = Date.UTC(y, m - 1, day) + (endOfDay ? 86399999 : 0);
  let ts = naive;
  for (let i = 0; i < 3; i++) ts = naive - tzOffsetMs(new Date(ts), timeZone);
  return new Date(ts);
}

function addDaysLocal(y: number, m: number, day: number, n: number): { y: number; m: number; day: number } {
  const t = new Date(Date.UTC(y, m - 1, day + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

export type PeriodKey = "thisWeek" | "lastWeek" | "thisMonth" | "lastMonth";

export function periodBounds(
  period: PeriodKey,
  timeZone: string,
  now: Date = new Date()
): { startDate: Date; endDate: Date } {
  const { y, m, day, dow } = localParts(now, timeZone);
  const sinceMonday = (dow + 6) % 7; // Monday = start of week
  let s: { y: number; m: number; day: number };
  let e: { y: number; m: number; day: number };
  switch (period) {
    case "thisWeek":
      s = addDaysLocal(y, m, day, -sinceMonday);
      e = addDaysLocal(s.y, s.m, s.day, 6);
      break;
    case "lastWeek":
      s = addDaysLocal(y, m, day, -sinceMonday - 7);
      e = addDaysLocal(s.y, s.m, s.day, 6);
      break;
    case "thisMonth": {
      s = { y, m, day: 1 };
      // last day of this month = day before the 1st of next month
      const nm = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
      e = addDaysLocal(nm.y, nm.m, 1, -1);
      break;
    }
    case "lastMonth": {
      const pm = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
      s = { ...pm, day: 1 };
      e = addDaysLocal(y, m, 1, -1);
      break;
    }
  }
  return {
    startDate: localEdgeUtc(s.y, s.m, s.day, timeZone, false),
    endDate: localEdgeUtc(e.y, e.m, e.day, timeZone, true),
  };
}
