CREATE TABLE "InboundReplyForward" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "followUpId" TEXT NOT NULL,
  "estimateId" TEXT,
  "leadId" TEXT,
  "cancelledCount" INTEGER NOT NULL,
  "recipient" TEXT,
  "subject" TEXT,
  "body" TEXT,
  "state" TEXT NOT NULL DEFAULT 'PENDING',
  "claimToken" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "deadline" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "providerId" TEXT,
  CONSTRAINT "InboundReplyForward_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InboundReplyForward_state_deadline_idx" ON "InboundReplyForward"("state", "deadline");
