CREATE TYPE "TheoryAssessmentState" AS ENUM ('in_progress', 'submitted', 'auto_submitted', 'interrupted');

CREATE TABLE "TheoryAssessmentTask" (
  "id" TEXT PRIMARY KEY,
  "classId" TEXT NOT NULL REFERENCES "TeachingClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdByUserId" TEXT NOT NULL REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "paperVersionId" TEXT NOT NULL REFERENCES "TheoryPaperVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operationId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "className" TEXT NOT NULL,
  "paperTitle" TEXT NOT NULL,
  "questions" JSONB NOT NULL,
  "totalPoints" DECIMAL(12,2) NOT NULL,
  "opensAt" TIMESTAMP(3) NOT NULL,
  "closesAt" TIMESTAMP(3) NOT NULL,
  "durationMinutes" INTEGER,
  "maxAttempts" INTEGER NOT NULL,
  "aggregation" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "publishedAt" TIMESTAMP(3),
  "resultsPublishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TheoryAssessmentTask_window_check" CHECK ("opensAt" < "closesAt"),
  CONSTRAINT "TheoryAssessmentTask_attempts_check" CHECK ("maxAttempts" > 0 AND ("durationMinutes" IS NULL OR "durationMinutes" > 0)),
  CONSTRAINT "TheoryAssessmentTask_aggregation_check" CHECK ("aggregation" IN ('highest', 'latest'))
);
CREATE UNIQUE INDEX "TheoryAssessmentTask_createdByUserId_operationId_key" ON "TheoryAssessmentTask" ("createdByUserId", "operationId");
CREATE INDEX "TheoryAssessmentTask_classId_createdAt_id_idx" ON "TheoryAssessmentTask" ("classId", "createdAt", "id");

CREATE TABLE "TheoryAssessmentParticipant" (
  "taskId" TEXT NOT NULL REFERENCES "TheoryAssessmentTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "userId" TEXT NOT NULL REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "username" TEXT NOT NULL,
  "revokedAt" TIMESTAMP(3),
  PRIMARY KEY ("taskId", "userId")
);
CREATE INDEX "TheoryAssessmentParticipant_userId_taskId_idx" ON "TheoryAssessmentParticipant" ("userId", "taskId");

CREATE TABLE "TheoryAssessmentAttempt" (
  "id" TEXT PRIMARY KEY,
  "taskId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "state" "TheoryAssessmentState" NOT NULL DEFAULT 'in_progress',
  "revision" INTEGER NOT NULL DEFAULT 1,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "deadline" TIMESTAMP(3) NOT NULL,
  "endedAt" TIMESTAMP(3),
  "endReason" TEXT,
  FOREIGN KEY ("taskId", "userId") REFERENCES "TheoryAssessmentParticipant"("taskId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TheoryAssessmentAttempt_taskId_userId_number_key" ON "TheoryAssessmentAttempt" ("taskId", "userId", "number");
CREATE UNIQUE INDEX "TheoryAssessmentAttempt_one_active_key" ON "TheoryAssessmentAttempt" ("taskId", "userId") WHERE "state" = 'in_progress';
CREATE INDEX "TheoryAssessmentAttempt_state_deadline_id_idx" ON "TheoryAssessmentAttempt" ("state", "deadline", "id");
CREATE INDEX "TheoryAssessmentAttempt_userId_state_idx" ON "TheoryAssessmentAttempt" ("userId", "state");

CREATE TABLE "TheoryAssessmentStartRequest" (
  "taskId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "attemptId" TEXT NOT NULL REFERENCES "TheoryAssessmentAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  PRIMARY KEY ("taskId", "userId", "operationId")
);
CREATE INDEX "TheoryAssessmentStartRequest_attemptId_idx" ON "TheoryAssessmentStartRequest" ("attemptId");

CREATE TABLE "TheoryAssessmentAnswer" (
  "attemptId" TEXT NOT NULL REFERENCES "TheoryAssessmentAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "questionId" TEXT NOT NULL,
  "selectedOptionIds" TEXT[] NOT NULL,
  "savedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("attemptId", "questionId")
);

CREATE TABLE "TheoryAssessmentResult" (
  "attemptId" TEXT PRIMARY KEY REFERENCES "TheoryAssessmentAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "status" TEXT NOT NULL CHECK ("status" IN ('scored', 'failed', 'needs_review')),
  "score" DECIMAL(12,2),
  "items" JSONB
);

CREATE FUNCTION "theory_assessment_cap_membership_deadline"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  class_deadline TIMESTAMP(3);
BEGIN
  IF NEW."removedAt" IS NOT NULL OR NEW."legacyReviewRequired" THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD."removedAt" IS NULL AND NOT OLD."legacyReviewRequired"
     AND OLD."classId" = NEW."classId" THEN RETURN NEW; END IF;
  SELECT "expiresAt" INTO class_deadline FROM "TeachingClass" WHERE "id" = NEW."classId" AND "deletedAt" IS NULL;
  UPDATE "TheoryAssessmentAttempt" SET "deadline" = class_deadline
  WHERE "userId" = NEW."userId" AND "state" = 'in_progress' AND "deadline" > class_deadline;
  RETURN NEW;
END $$;
CREATE TRIGGER "theory_assessment_membership_deadline"
AFTER INSERT OR UPDATE OF "classId", "removedAt", "legacyReviewRequired" ON "ClassEnrollment"
FOR EACH ROW EXECUTE FUNCTION "theory_assessment_cap_membership_deadline"();

CREATE FUNCTION "theory_assessment_cap_class_deadline"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."expiresAt" IS NULL OR (OLD."expiresAt" IS NOT NULL AND NEW."expiresAt" >= OLD."expiresAt") THEN RETURN NEW; END IF;
  UPDATE "TheoryAssessmentAttempt" AS attempt SET "deadline" = NEW."expiresAt"
  FROM "ClassEnrollment" AS enrollment
  WHERE enrollment."classId" = NEW."id" AND enrollment."removedAt" IS NULL AND NOT enrollment."legacyReviewRequired"
    AND enrollment."userId" = attempt."userId" AND attempt."state" = 'in_progress' AND attempt."deadline" > NEW."expiresAt";
  RETURN NEW;
END $$;
CREATE TRIGGER "theory_assessment_class_deadline"
AFTER UPDATE OF "expiresAt" ON "TeachingClass"
FOR EACH ROW EXECUTE FUNCTION "theory_assessment_cap_class_deadline"();
