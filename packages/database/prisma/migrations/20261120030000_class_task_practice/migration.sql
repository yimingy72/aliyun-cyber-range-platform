CREATE TYPE "TheoryTaskKind" AS ENUM ('assessment', 'practice');
ALTER TABLE "TheoryAssessmentTask" ADD COLUMN "kind" "TheoryTaskKind" NOT NULL DEFAULT 'assessment';
ALTER TABLE "TheoryAssessmentTask" ALTER COLUMN "maxAttempts" DROP NOT NULL;
ALTER TABLE "TheoryAssessmentTask" DROP CONSTRAINT "TheoryAssessmentTask_attempts_check";
ALTER TABLE "TheoryAssessmentTask" ADD CONSTRAINT "TheoryAssessmentTask_attempts_check" CHECK (
  ("kind" = 'assessment' AND "maxAttempts" IS NOT NULL AND "maxAttempts" > 0 AND ("durationMinutes" IS NULL OR "durationMinutes" > 0)) OR
  ("kind" = 'practice' AND "maxAttempts" IS NULL AND "durationMinutes" IS NULL)
);

-- Closing the original enrollment must be visible even if the learner returns before reconciliation.
CREATE FUNCTION "theory_practice_end_original_membership"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."removedAt" IS NOT NULL OR OLD."legacyReviewRequired" OR
     (NEW."removedAt" IS NULL AND NOT NEW."legacyReviewRequired" AND OLD."classId" = NEW."classId") THEN
    RETURN NEW;
  END IF;
  UPDATE "TheoryAssessmentAttempt" AS attempt
  SET "deadline" = LEAST(attempt."deadline", now() AT TIME ZONE 'UTC'), "endReason" = 'practice_membership_changed'
  FROM "TheoryAssessmentTask" AS task
  WHERE attempt."taskId" = task.id AND attempt."userId" = OLD."userId" AND attempt."state" = 'in_progress'
    AND task."kind" = 'practice' AND task."classId" = OLD."classId";
  RETURN NEW;
END $$;
CREATE TRIGGER "theory_practice_end_original_membership"
AFTER UPDATE OF "classId", "removedAt", "legacyReviewRequired" ON "ClassEnrollment"
FOR EACH ROW EXECUTE FUNCTION "theory_practice_end_original_membership"();
