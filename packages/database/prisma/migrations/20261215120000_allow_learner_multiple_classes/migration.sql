-- Allow class-managed learners to belong to multiple active classes within the same workspace,
-- while enforcing at most one active enrollment per (classId, userId).
DROP INDEX IF EXISTS "ClassEnrollment_one_current_user";
CREATE UNIQUE INDEX IF NOT EXISTS "ClassEnrollment_one_current_class_user"
  ON "ClassEnrollment"("classId", "userId")
  WHERE "removedAt" IS NULL AND NOT "legacyReviewRequired";
