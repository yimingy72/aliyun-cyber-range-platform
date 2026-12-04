-- Private instances stay private, including those whose owners happen to be enrolled learners.
ALTER TABLE "RangeInstance"
  ADD COLUMN "teachingAttemptId" TEXT REFERENCES "TheoryAssessmentAttempt"("id") ON DELETE RESTRICT,
  ADD COLUMN "teachingPaperItemId" TEXT REFERENCES "TheoryPaperItem"("id") ON DELETE RESTRICT,
  ADD CONSTRAINT "RangeInstance_complete_teaching_origin" CHECK (("teachingAttemptId" IS NULL) = ("teachingPaperItemId" IS NULL));
CREATE INDEX "RangeInstance_teaching_origin_idx" ON "RangeInstance" ("teachingAttemptId", "instanceMode", "createdAt" DESC) WHERE "teachingAttemptId" IS NOT NULL;
CREATE UNIQUE INDEX "RangeInstance_active_teaching_item_key" ON "RangeInstance" ("teachingAttemptId", "teachingPaperItemId") WHERE "teachingAttemptId" IS NOT NULL AND status <> 'destroyed';

CREATE FUNCTION guard_teaching_instance_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."teachingAttemptId" IS DISTINCT FROM OLD."teachingAttemptId" OR NEW."teachingPaperItemId" IS DISTINCT FROM OLD."teachingPaperItemId"
      OR (OLD."teachingAttemptId" IS NOT NULL AND (NEW."cloudWorkspaceId", NEW."ownerUserId", NEW."creatorUserId", NEW."instanceMode") IS DISTINCT FROM (OLD."cloudWorkspaceId", OLD."ownerUserId", OLD."creatorUserId", OLD."instanceMode")) THEN
      RAISE EXCEPTION 'Cannot change the teaching origin of a range instance' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."teachingAttemptId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "TheoryAssessmentAttempt" a
    JOIN "TheoryAssessmentParticipant" student ON student."taskId" = a."taskId" AND student."userId" = a."userId"
    JOIN "TheoryAssessmentTask" t ON t.id = a."taskId"
    JOIN "TeachingClass" c ON c.id = t."classId"
    JOIN "TheoryPaperItem" item ON item."paperVersionId" = t."paperVersionId"
    JOIN "TheoryQuestionVersion" q ON q.id = item."questionVersionId"
    WHERE a.id = NEW."teachingAttemptId" AND item.id = NEW."teachingPaperItemId" AND q.type::text = 'practical'
      AND c."cloudWorkspaceId" = NEW."cloudWorkspaceId" AND c."deletedAt" IS NULL AND t."publishedAt" IS NOT NULL
      AND student."revokedAt" IS NULL AND a.state = 'in_progress' AND a."userId" = NEW."creatorUserId" AND a."userId" = NEW."ownerUserId"
      AND t."opensAt" <= statement_timestamp() AND LEAST(a.deadline, t."closesAt", c."expiresAt") > statement_timestamp()
  ) THEN RAISE EXCEPTION 'Teaching origin does not match the participant, paper or workspace' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "RangeInstance_protect_teaching_origin" BEFORE INSERT OR UPDATE OF "teachingAttemptId", "teachingPaperItemId", "cloudWorkspaceId", "ownerUserId", "creatorUserId", "instanceMode" ON "RangeInstance" FOR EACH ROW EXECUTE FUNCTION guard_teaching_instance_origin();

INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT role.id, p.permission FROM "PlatformRole" role CROSS JOIN (VALUES ('teaching.instance.read'),('teaching.instance.release')) AS p(permission)
WHERE role.key IN ('teacher','teaching_admin','platform_admin') ON CONFLICT DO NOTHING;
