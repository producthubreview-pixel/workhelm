CREATE TYPE "FollowUpSequence" AS ENUM ('LEAD', 'ESTIMATE');

-- Tables the Phase 1 code expects but production does not have yet:
CREATE TABLE "AutomationSetting" (
  "userId" TEXT NOT NULL,
  "automationEnabled" BOOLEAN NOT NULL DEFAULT false,
  "simulatedDelivery" BOOLEAN NOT NULL DEFAULT true,
  "sendingMode" TEXT NOT NULL DEFAULT 'manual',
  "estimateFollowUpDays" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  "leadFollowUpDays" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  "businessHoursStart" INTEGER,
  "businessHoursEnd" INTEGER,
  "dailySendCap" INTEGER,
  "preferredChannel" TEXT,
  "reviewRequestsEnabled" BOOLEAN NOT NULL DEFAULT true,
  "reviewRequestTrigger" TEXT NOT NULL DEFAULT 'manual',
  "reviewRequestDelayDays" INTEGER NOT NULL DEFAULT 3,
  "reactivationEnabled" BOOLEAN NOT NULL DEFAULT false,
  "reactivationAfterDays" INTEGER NOT NULL DEFAULT 14,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AutomationSetting_pkey" PRIMARY KEY ("userId")
);

CREATE TABLE "SchedulerLock" (
  "id" TEXT NOT NULL,
  "busy" BOOLEAN NOT NULL DEFAULT false,
  "claimedAt" TIMESTAMP(3),
  "claimToken" TEXT,
  CONSTRAINT "SchedulerLock_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "DailySendCounter" (
  "userId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "count" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "DailySendCounter_pkey" PRIMARY KEY ("userId", "day")
);

ALTER TABLE "FollowUp"
  ADD COLUMN "sequence" "FollowUpSequence",
  ADD COLUMN "replyToken" TEXT,
  ADD COLUMN "stoppedReason" TEXT,
  ADD COLUMN "repliedAt" TIMESTAMP(3);

-- Existing follow-ups keep their meaning: estimate-linked rows are the
-- estimate sequence; lead-only rows predate lead sequences but are lead-scoped.
UPDATE "FollowUp" SET "sequence" = 'ESTIMATE' WHERE "estimateId" IS NOT NULL;
UPDATE "FollowUp" SET "sequence" = 'LEAD' WHERE "estimateId" IS NULL AND "leadId" IS NOT NULL;

CREATE UNIQUE INDEX "FollowUp_replyToken_key" ON "FollowUp"("replyToken");
CREATE INDEX "FollowUp_userId_sequence_idx" ON "FollowUp"("userId", "sequence");

ALTER TABLE "Estimate"
  ADD COLUMN "followUpAnchorAt" TIMESTAMP(3);

ALTER TABLE "Lead"
  ADD COLUMN "optedOutAt" TIMESTAMP(3),
  ADD COLUMN "optOutSource" TEXT;

ALTER TABLE "Customer"
  ADD COLUMN "optedOutAt" TIMESTAMP(3),
  ADD COLUMN "optOutSource" TEXT;

