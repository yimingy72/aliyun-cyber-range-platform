BEGIN;

ALTER TYPE "TheoryAssessmentState" ADD VALUE 'abandoned';

CREATE TABLE "TheoryAssessmentPaperSnapshot" (
    "taskId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "paperVersionId" TEXT NOT NULL,
    "questions" JSONB NOT NULL,
    "totalPoints" DECIMAL(12,2) NOT NULL,
    "scoringVersion" TEXT NOT NULL,
    CONSTRAINT "TheoryAssessmentPaperSnapshot_pkey" PRIMARY KEY ("taskId", "revision"),
    CONSTRAINT "TheoryAssessmentPaperSnapshot_taskId_fkey"
      FOREIGN KEY ("taskId") REFERENCES "TheoryAssessmentTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "TheoryAssessmentPaperSnapshot_paperVersionId_fkey"
      FOREIGN KEY ("paperVersionId") REFERENCES "TheoryPaperVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE "TheoryAssessmentAttempt" ADD COLUMN "paperRevision" INTEGER;
ALTER TABLE "TheoryAssessmentStartRequest" ADD COLUMN "replacesAttemptId" TEXT;

INSERT INTO "TheoryAssessmentPaperSnapshot" ("taskId", "revision", "paperVersionId", "questions", "totalPoints", "scoringVersion")
SELECT t."id", t."revision", t."paperVersionId", t."questions", t."totalPoints", t."scoringVersion"
FROM "TheoryAssessmentTask" t
WHERE EXISTS (SELECT 1 FROM "TheoryAssessmentAttempt" a WHERE a."taskId" = t."id");

UPDATE "TheoryAssessmentAttempt" a
SET "paperRevision" = t."revision"
FROM "TheoryAssessmentTask" t
WHERE a."taskId" = t."id";

ALTER TABLE "TheoryAssessmentAttempt" ADD CONSTRAINT "TheoryAssessmentAttempt_taskId_paperRevision_fkey"
  FOREIGN KEY ("taskId", "paperRevision") REFERENCES "TheoryAssessmentPaperSnapshot"("taskId", "revision")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "TheoryAssessmentAttempt_taskId_paperRevision_idx" ON "TheoryAssessmentAttempt"("taskId", "paperRevision");
CREATE INDEX "TheoryAssessmentPaperSnapshot_paperVersionId_idx" ON "TheoryAssessmentPaperSnapshot"("paperVersionId");
CREATE INDEX "TheoryAssessmentTask_paperVersionId_closesAt_idx" ON "TheoryAssessmentTask"("paperVersionId", "closesAt");

COMMIT;
