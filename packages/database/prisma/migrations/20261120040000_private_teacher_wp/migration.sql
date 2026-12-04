CREATE TABLE "TeachingQuestionWp" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "cloudWorkspaceId" TEXT NOT NULL,
  "uploadedByUserId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "size" INTEGER NOT NULL CHECK ("size" BETWEEN 1 AND 96000),
  "objectKey" TEXT NOT NULL UNIQUE,
  "sha256" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE "TheoryQuestionVersion"
  ADD COLUMN "teacherWpObjectId" TEXT REFERENCES "TeachingQuestionWp"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "TheoryQuestionVersion_teacherWpObjectId_idx" ON "TheoryQuestionVersion"("teacherWpObjectId");
