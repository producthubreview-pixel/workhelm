-- AlterEnum
ALTER TYPE "FollowUpStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "optedOut" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Estimate" ADD COLUMN     "jobCompletedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "FollowUp" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "deliveredAt" TIMESTAMP(3),
ADD COLUMN     "deliveryOutcome" TEXT,
ADD COLUMN     "dispatchStartedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "optedOut" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "reviewLink" TEXT;

-- CreateTable
CREATE TABLE "ActivityLog" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "followUpId" TEXT,
    "estimateId" TEXT,
    "leadId" TEXT,
    "detail" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ActivityLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageCounter" (
    "userId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "draftsCreated" INTEGER NOT NULL DEFAULT 0,
    "simulatedSends" INTEGER NOT NULL DEFAULT 0,
    "estimatesCreated" INTEGER NOT NULL DEFAULT 0,
    "estimatesMarkedSent" INTEGER NOT NULL DEFAULT 0,
    "manualTicks" INTEGER NOT NULL DEFAULT 0,
    "cronTicks" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "UsageCounter_pkey" PRIMARY KEY ("userId","day")
);

-- AlterTable
ALTER TABLE "FollowUp" ADD COLUMN     "deliveredEmail" TEXT,
ADD COLUMN     "providerEmailId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "FollowUp_providerEmailId_key" ON "FollowUp"("providerEmailId");
