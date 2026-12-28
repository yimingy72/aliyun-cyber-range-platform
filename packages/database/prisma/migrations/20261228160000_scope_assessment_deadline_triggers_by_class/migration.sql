-- Scope assessment attempt deadline triggers to tasks belonging to the affected class
-- so multi-class learners' active attempts in Class A are never truncated by Class B,
-- while preserving deadline capping when a learner has transferred out of the task's
-- original class and has no other active class with a later expiry.

CREATE OR REPLACE FUNCTION "theory_assessment_cap_membership_deadline"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  class_deadline TIMESTAMP(3);
BEGIN
  IF NEW."removedAt" IS NOT NULL OR NEW."legacyReviewRequired" THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD."removedAt" IS NULL AND NOT OLD."legacyReviewRequired"
     AND OLD."classId" = NEW."classId" THEN RETURN NEW; END IF;
  SELECT "expiresAt" INTO class_deadline FROM "TeachingClass" WHERE "id" = NEW."classId" AND "deletedAt" IS NULL;
  IF class_deadline IS NULL THEN RETURN NEW; END IF;
  UPDATE "TheoryAssessmentAttempt" AS attempt
  SET "deadline" = class_deadline
  FROM "TheoryAssessmentTask" AS task
  WHERE attempt."taskId" = task."id"
    AND attempt."userId" = NEW."userId"
    AND attempt."state" = 'in_progress'
    AND attempt."deadline" > class_deadline
    AND (
      task."classId" = NEW."classId"
      OR NOT EXISTS (
        SELECT 1
        FROM "ClassEnrollment" AS active
        JOIN "TeachingClass" AS active_class ON active_class."id" = active."classId"
        WHERE active."userId" = NEW."userId"
          AND active."removedAt" IS NULL
          AND NOT active."legacyReviewRequired"
          AND active_class."deletedAt" IS NULL
          AND (
            active."classId" = task."classId"
            OR (active."classId" <> NEW."classId" AND active_class."expiresAt" > class_deadline)
          )
      )
    );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION "theory_assessment_cap_class_deadline"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."expiresAt" IS NULL OR (OLD."expiresAt" IS NOT NULL AND NEW."expiresAt" >= OLD."expiresAt") THEN RETURN NEW; END IF;
  UPDATE "TheoryAssessmentAttempt" AS attempt
  SET "deadline" = NEW."expiresAt"
  FROM "TheoryAssessmentTask" AS task,
       "ClassEnrollment" AS enrollment
  WHERE attempt."taskId" = task."id"
    AND enrollment."classId" = NEW."id"
    AND enrollment."removedAt" IS NULL
    AND NOT enrollment."legacyReviewRequired"
    AND enrollment."userId" = attempt."userId"
    AND attempt."state" = 'in_progress'
    AND attempt."deadline" > NEW."expiresAt"
    AND (
      task."classId" = NEW."id"
      OR NOT EXISTS (
        SELECT 1
        FROM "ClassEnrollment" AS active
        JOIN "TeachingClass" AS active_class ON active_class."id" = active."classId"
        WHERE active."userId" = attempt."userId"
          AND active."removedAt" IS NULL
          AND NOT active."legacyReviewRequired"
          AND active_class."deletedAt" IS NULL
          AND (
            active."classId" = task."classId"
            OR (active."classId" <> NEW."id" AND active_class."expiresAt" > NEW."expiresAt")
          )
      )
    );
  RETURN NEW;
END $$;
