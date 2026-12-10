CREATE TYPE "MessageTemplateCategory_new" AS ENUM ('NEW_LEAD','ESTIMATE_SENT','ESTIMATE_UPDATED','FOLLOW_UP','APPOINTMENT','THANK_YOU','REVIEW_REQUEST','REACTIVATION');
ALTER TABLE "MessageTemplate" ALTER COLUMN "category" DROP DEFAULT;
ALTER TABLE "MessageTemplate" ALTER COLUMN "category" TYPE "MessageTemplateCategory_new"
  USING (CASE WHEN "category"::text IN ('FOLLOW_UP_1','FOLLOW_UP_2') THEN 'FOLLOW_UP' ELSE "category"::text END)::"MessageTemplateCategory_new";
ALTER TABLE "FollowUp" ALTER COLUMN "templateCategory" TYPE "MessageTemplateCategory_new"
  USING (CASE WHEN "templateCategory" IS NULL THEN NULL WHEN "templateCategory"::text IN ('FOLLOW_UP_1','FOLLOW_UP_2') THEN 'FOLLOW_UP' ELSE "templateCategory"::text END)::"MessageTemplateCategory_new";
ALTER TYPE "MessageTemplateCategory" RENAME TO "MessageTemplateCategory_old";
ALTER TYPE "MessageTemplateCategory_new" RENAME TO "MessageTemplateCategory";
DROP TYPE "MessageTemplateCategory_old";
ALTER TABLE "MessageTemplate" ALTER COLUMN "category" SET DEFAULT 'NEW_LEAD'::"MessageTemplateCategory";
