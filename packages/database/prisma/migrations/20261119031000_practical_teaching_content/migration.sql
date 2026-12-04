ALTER TYPE "TheoryQuestionType" ADD VALUE 'practical';

ALTER TABLE "TheoryQuestionVersion"
  ADD COLUMN "subquestions" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "attachments" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "teacherWp" TEXT NOT NULL DEFAULT '';

ALTER TABLE "TheoryPaperVersion"
  ADD COLUMN "practicalQuestionCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "practicalPoints" DECIMAL(12,2) NOT NULL DEFAULT 0;

ALTER TABLE "TheoryPaperItem" ADD COLUMN "subquestionPoints" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "TheoryAssessmentAnswer" ADD COLUMN "textAnswer" TEXT;

CREATE TABLE "TeachingQuestionAttachment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cloudWorkspaceId" TEXT NOT NULL,
  "uploadedByUserId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "size" INTEGER NOT NULL CHECK ("size" BETWEEN 1 AND 10485760),
  "objectKey" TEXT NOT NULL UNIQUE,
  "sha256" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "verifiedAt" TIMESTAMP(3),
  "linkedAt" TIMESTAMP(3)
);
CREATE INDEX "TeachingQuestionAttachment_cloudWorkspaceId_uploadedByUserId_l_idx"
  ON "TeachingQuestionAttachment"("cloudWorkspaceId", "uploadedByUserId", "linkedAt");
