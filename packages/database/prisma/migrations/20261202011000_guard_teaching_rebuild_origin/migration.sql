-- An active round may still use an older paper after the task adopts a newer revision.
CREATE OR REPLACE FUNCTION guard_teaching_instance_origin() RETURNS trigger LANGUAGE plpgsql AS $$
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
    LEFT JOIN "TheoryAssessmentPaperSnapshot" paper ON paper."taskId" = a."taskId" AND paper.revision = a."paperRevision"
    JOIN "TheoryPaperItem" item ON item."paperVersionId" = COALESCE(paper."paperVersionId", t."paperVersionId")
    JOIN "TheoryQuestionVersion" q ON q.id = item."questionVersionId"
    WHERE a.id = NEW."teachingAttemptId" AND item.id = NEW."teachingPaperItemId" AND q.type::text = 'practical'
      AND c."cloudWorkspaceId" = NEW."cloudWorkspaceId" AND c."deletedAt" IS NULL AND t."publishedAt" IS NOT NULL
      AND student."revokedAt" IS NULL AND a.state = 'in_progress' AND a."environmentCloseRequestedAt" IS NULL AND a."userId" = NEW."ownerUserId"
      AND (a."userId" = NEW."creatorUserId" OR EXISTS (
        SELECT 1 FROM "TeachingEnvironmentRebuild" r
        JOIN "RangeInstance" previous_instance ON previous_instance.id = r."oldInstanceId" AND previous_instance."cloudWorkspaceId" = r."cloudWorkspaceId"
        JOIN "ProvisionJob" release ON release.id = previous_instance."lastJobId" AND release."rangeInstanceId" = previous_instance.id AND release."cloudWorkspaceId" = previous_instance."cloudWorkspaceId"
        JOIN "ProvisionJob" requested ON requested.id = r."destroyJobId" AND requested."rangeInstanceId" = previous_instance.id AND requested."cloudWorkspaceId" = previous_instance."cloudWorkspaceId"
        WHERE r.id = NEW.id AND r.state = 'waiting' AND r."newInstanceId" IS NULL AND r."actorId" = NEW."creatorUserId"
          AND r."learnerId" = a."userId" AND r."cloudWorkspaceId" = c."cloudWorkspaceId" AND r."classId" = c.id AND r."taskId" = t.id
          AND r."attemptId" = a.id AND r."paperItemId" = item.id AND r.deadline >= NEW."expiresAt"
          AND previous_instance."ownerUserId" = r."learnerId" AND previous_instance."teachingAttemptId" = a.id AND previous_instance."teachingPaperItemId" = item.id
          AND previous_instance."instanceMode" = NEW."instanceMode" AND previous_instance.status = 'destroyed' AND requested."jobType" = 'destroy' AND release.status = 'succeeded'
          AND (release.id = requested.id OR requested.status = 'failed' AND requested."finishedAt" <= release."createdAt"
            AND (release."jobType" = 'destroy' OR release."jobType" = 'retry' AND coalesce(release."topologySnapshot"->>'operation','destroy') = 'destroy')
            AND (previous_instance."instanceMode" = 'single' AND release."jobType" = 'destroy' AND previous_instance."singleInstanceConfig"->>'executionBackend' = 'opentofu'
              OR EXISTS (SELECT 1 FROM "ProvisionJobStepLog" log WHERE log."jobId" = release.id AND log."cloudWorkspaceId" = r."cloudWorkspaceId"
              AND log."stepName" = 'verify_destroy' AND log.status = 'succeeded')))))
      AND t."opensAt" <= statement_timestamp() AND LEAST(a.deadline, t."closesAt", c."expiresAt") > statement_timestamp()
  ) THEN RAISE EXCEPTION 'Teaching origin does not match the participant, paper or workspace' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE "TeachingEnvironmentRebuild" ADD CONSTRAINT "TeachingEnvironmentRebuild_replacement_identity" CHECK ("newInstanceId" IS NULL OR "newInstanceId" = id);
