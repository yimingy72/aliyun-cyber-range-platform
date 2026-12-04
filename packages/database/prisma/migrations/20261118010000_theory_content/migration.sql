BEGIN;

CREATE TYPE "TheoryContentVisibility" AS ENUM ('private', 'public');
CREATE TYPE "TheoryQuestionType" AS ENUM ('single_choice', 'multiple_choice', 'true_false');

CREATE TABLE "TheoryQuestion" (
  "id" TEXT PRIMARY KEY,
  "cloudWorkspaceId" TEXT NOT NULL REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdByUserId" TEXT NOT NULL REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "visibility" "TheoryContentVisibility" NOT NULL DEFAULT 'public',
  "currentVersionId" TEXT,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TheoryQuestionVersion" (
  "id" TEXT PRIMARY KEY,
  "questionId" TEXT NOT NULL REFERENCES "TheoryQuestion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "version" INTEGER NOT NULL CHECK ("version" > 0),
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "prompt" TEXT NOT NULL,
  "type" "TheoryQuestionType" NOT NULL,
  "knowledgeType" TEXT,
  "tags" TEXT[] NOT NULL,
  "options" JSONB NOT NULL,
  "correctOptionIds" TEXT[] NOT NULL,
  "explanation" TEXT NOT NULL,
  "defaultPoints" DECIMAL(12,2) NOT NULL CHECK ("defaultPoints" > 0),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE "TheoryQuestion" ADD CONSTRAINT "TheoryQuestion_currentVersionId_fkey"
  FOREIGN KEY ("currentVersionId") REFERENCES "TheoryQuestionVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "TheoryQuestion_currentVersionId_key" ON "TheoryQuestion"("currentVersionId");
CREATE INDEX "TheoryQuestion_platform_list_idx" ON "TheoryQuestion"("cloudWorkspaceId", "visibility", "deletedAt", "createdAt", "id");
CREATE INDEX "TheoryQuestion_author_list_idx" ON "TheoryQuestion"("cloudWorkspaceId", "createdByUserId", "deletedAt", "createdAt", "id");
CREATE UNIQUE INDEX "TheoryQuestionVersion_questionId_version_key" ON "TheoryQuestionVersion"("questionId", "version");

CREATE TABLE "TheoryPaper" (
  "id" TEXT PRIMARY KEY,
  "cloudWorkspaceId" TEXT NOT NULL REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdByUserId" TEXT NOT NULL REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "visibility" "TheoryContentVisibility" NOT NULL DEFAULT 'private',
  "currentVersionId" TEXT,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TheoryPaperVersion" (
  "id" TEXT PRIMARY KEY,
  "paperId" TEXT NOT NULL REFERENCES "TheoryPaper"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "version" INTEGER NOT NULL CHECK ("version" > 0),
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "questionCount" INTEGER NOT NULL CHECK ("questionCount" > 0),
  "totalPoints" DECIMAL(12,2) NOT NULL CHECK ("totalPoints" > 0),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE "TheoryPaper" ADD CONSTRAINT "TheoryPaper_currentVersionId_fkey"
  FOREIGN KEY ("currentVersionId") REFERENCES "TheoryPaperVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "TheoryPaper_currentVersionId_key" ON "TheoryPaper"("currentVersionId");
CREATE INDEX "TheoryPaper_platform_list_idx" ON "TheoryPaper"("cloudWorkspaceId", "visibility", "deletedAt", "createdAt", "id");
CREATE INDEX "TheoryPaper_author_list_idx" ON "TheoryPaper"("cloudWorkspaceId", "createdByUserId", "deletedAt", "createdAt", "id");
CREATE UNIQUE INDEX "TheoryPaperVersion_paperId_version_key" ON "TheoryPaperVersion"("paperId", "version");

CREATE TABLE "TheoryPaperItem" (
  "id" TEXT PRIMARY KEY,
  "paperVersionId" TEXT NOT NULL REFERENCES "TheoryPaperVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "questionVersionId" TEXT NOT NULL REFERENCES "TheoryQuestionVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "position" INTEGER NOT NULL CHECK ("position" > 0),
  "points" DECIMAL(12,2) NOT NULL CHECK ("points" > 0)
);
CREATE UNIQUE INDEX "TheoryPaperItem_paperVersionId_position_key" ON "TheoryPaperItem"("paperVersionId", "position");
CREATE UNIQUE INDEX "TheoryPaperItem_paperVersionId_questionVersionId_key" ON "TheoryPaperItem"("paperVersionId", "questionVersionId");
CREATE INDEX "TheoryPaperItem_questionVersionId_idx" ON "TheoryPaperItem"("questionVersionId");

CREATE FUNCTION preserve_theory_content_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Theory content versions are immutable';
END;
$$;
CREATE TRIGGER "TheoryQuestionVersion_immutable" BEFORE UPDATE OR DELETE ON "TheoryQuestionVersion" FOR EACH ROW EXECUTE FUNCTION preserve_theory_content_version();
CREATE TRIGGER "TheoryPaperVersion_immutable" BEFORE UPDATE OR DELETE ON "TheoryPaperVersion" FOR EACH ROW EXECUTE FUNCTION preserve_theory_content_version();
CREATE TRIGGER "TheoryPaperItem_immutable" BEFORE UPDATE OR DELETE ON "TheoryPaperItem" FOR EACH ROW EXECUTE FUNCTION preserve_theory_content_version();

COMMIT;
