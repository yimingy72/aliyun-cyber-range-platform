ALTER TABLE "TheoryAssessmentAttempt" ADD COLUMN "environmentCloseRequestedAt" TIMESTAMP(3);

UPDATE "TheoryAssessmentAttempt" AS attempt
SET "environmentCloseRequestedAt" = attempt."endedAt"
WHERE attempt.state <> 'in_progress' AND attempt."endedAt" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "RangeInstance" AS instance WHERE instance."teachingAttemptId" = attempt.id);

ALTER TABLE "TheoryAssessmentAttempt" ADD CONSTRAINT "TheoryAssessmentAttempt_closed_environment_requires_end"
  CHECK ("environmentCloseRequestedAt" IS NULL OR (state <> 'in_progress' AND "endedAt" IS NOT NULL));
CREATE INDEX "TheoryAssessmentAttempt_environmentCloseRequestedAt_idx" ON "TheoryAssessmentAttempt"("environmentCloseRequestedAt");
