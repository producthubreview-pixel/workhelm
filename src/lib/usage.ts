// Usage metering (Phase 12 "usage monitoring" groundwork - preparation only).
// Counts real events per account per account-timezone calendar day. COSTS ARE
// NEVER ESTIMATED HERE: no pricing inputs exist, so cost fields stay null and
// unknown rather than zeroed or invented.
//
// The upsert is a single atomic INSERT ... ON CONFLICT DO UPDATE (the same
// pattern as the DailySendCounter day-cap ledger): concurrent increments can
// never lose a count or fail a business mutation with a unique-violation
// race. Instrumentation failures are caught and logged, never thrown into the
// business path - metering must not turn a successful mutation into an
// apparent failure.
//
// Day-key caveats (surfaced on the Reports page): day keys are the account's
// timezone AT WRITE TIME - changing timezone later does not rewrite past
// rows; daily granularity means custom report ranges include the full first
// and last day; periods before metering began (2026-11-05) have no counters,
// which is absence of metering, not measured zero activity.
import { db } from "@/lib/db";
import { safeTimeZone } from "@/lib/reporting";

export const METERING_START_DAY = "2026-11-05";

export type UsageIncrements = Partial<{
  draftsCreated: number;
  simulatedSends: number;
  estimatesCreated: number;
  estimatesMarkedSent: number;
  manualTicks: number;
  cronTicks: number;
}>;

export async function recordUsage(
  userId: string,
  timeZone: string,
  inc: UsageIncrements
): Promise<void> {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  try {
    await db.$executeRaw`
      INSERT INTO "UsageCounter" ("userId", "day", "draftsCreated", "simulatedSends", "estimatesCreated", "estimatesMarkedSent", "manualTicks", "cronTicks")
      VALUES (${userId}, ${day}, ${inc.draftsCreated ?? 0}, ${inc.simulatedSends ?? 0}, ${inc.estimatesCreated ?? 0}, ${inc.estimatesMarkedSent ?? 0}, ${inc.manualTicks ?? 0}, ${inc.cronTicks ?? 0})
      ON CONFLICT ("userId", "day") DO UPDATE SET
        "draftsCreated" = "UsageCounter"."draftsCreated" + EXCLUDED."draftsCreated",
        "simulatedSends" = "UsageCounter"."simulatedSends" + EXCLUDED."simulatedSends",
        "estimatesCreated" = "UsageCounter"."estimatesCreated" + EXCLUDED."estimatesCreated",
        "estimatesMarkedSent" = "UsageCounter"."estimatesMarkedSent" + EXCLUDED."estimatesMarkedSent",
        "manualTicks" = "UsageCounter"."manualTicks" + EXCLUDED."manualTicks",
        "cronTicks" = "UsageCounter"."cronTicks" + EXCLUDED."cronTicks"`;
  } catch (err) {
    console.error("[usage] counter update failed (business path unaffected):", err);
  }
}
