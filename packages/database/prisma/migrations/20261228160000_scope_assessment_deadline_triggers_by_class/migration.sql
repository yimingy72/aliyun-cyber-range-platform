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
  IF NEW."deletedAt" IS NOT NULL OR NEW."expiresAt" IS NULL
     OR (OLD."expiresAt" IS NOT NULL AND NEW."expiresAt" >= OLD."expiresAt") THEN
    RETURN NEW;
  END IF;

  -- 1. Attempts belonging to tasks in this class are always capped to this class's expiresAt.
  UPDATE "TheoryAssessmentAttempt" AS attempt
  SET "deadline" = NEW."expiresAt"
  FROM "TheoryAssessmentTask" AS task,
       "ClassEnrollment" AS enrollment
  WHERE attempt."taskId" = task."id"
    AND task."classId" = NEW."id"
    AND enrollment."classId" = NEW."id"
    AND enrollment."removedAt" IS NULL
    AND NOT enrollment."legacyReviewRequired"
    AND enrollment."userId" = attempt."userId"
    AND attempt."state" = 'in_progress'
    AND attempt."deadline" > NEW."expiresAt";

  -- 2. Attempts whose learner has already left the task's original class are tightened to
  --    GREATEST(NEW."expiresAt", max other active non-deleted class expiresAt).
  UPDATE "TheoryAssessmentAttempt" AS attempt
  SET "deadline" = capped."target_deadline"
  FROM (
    SELECT
      a."id" AS "attempt_id",
      GREATEST(
        NEW."expiresAt",
        COALESCE(
          (
            SELECT MAX(active_class."expiresAt")
            FROM "ClassEnrollment" AS active
            JOIN "TeachingClass" AS active_class ON active_class."id" = active."classId"
            WHERE active."userId" = a."userId"
              AND active."removedAt" IS NULL
              AND NOT active."legacyReviewRequired"
              AND active_class."deletedAt" IS NULL
              AND active."classId" <> NEW."id"
              AND active_class."expiresAt" IS NOT NULL
          ),
          NEW."expiresAt"
        )
      ) AS "target_deadline"
    FROM "TheoryAssessmentAttempt" AS a
    JOIN "TheoryAssessmentTask" AS task ON task."id" = a."taskId"
    JOIN "ClassEnrollment" AS enrollment ON enrollment."userId" = a."userId"
    WHERE task."classId" <> NEW."id"
      AND enrollment."classId" = NEW."id"
      AND enrollment."removedAt" IS NULL
      AND NOT enrollment."legacyReviewRequired"
      AND a."state" = 'in_progress'
      AND NOT EXISTS (
        SELECT 1
        FROM "ClassEnrollment" AS orig
        JOIN "TeachingClass" AS orig_class ON orig_class."id" = orig."classId"
        WHERE orig."userId" = a."userId"
          AND orig."classId" = task."classId"
          AND orig."removedAt" IS NULL
          AND NOT orig."legacyReviewRequired"
          AND orig_class."deletedAt" IS NULL
      )
  ) AS capped
  WHERE attempt."id" = capped."attempt_id"
    AND attempt."state" = 'in_progress'
    AND attempt."deadline" > capped."target_deadline";

  RETURN NEW;
END $$;
