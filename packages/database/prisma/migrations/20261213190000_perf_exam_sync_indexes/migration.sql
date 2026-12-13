-- Purely additive, non-destructive composite indexes for multi-user exam score sync & high-concurrency queries.
CREATE INDEX IF NOT EXISTS "TheoryAssessmentTask_closesAt_publishedAt_idx"
  ON "TheoryAssessmentTask"("closesAt", "publishedAt");

CREATE INDEX IF NOT EXISTS "TheoryAssessmentTask_classId_closesAt_opensAt_idx"
  ON "TheoryAssessmentTask"("classId", "closesAt", "opensAt");

CREATE INDEX IF NOT EXISTS "TheoryAssessmentParticipant_taskId_username_userId_idx"
  ON "TheoryAssessmentParticipant"("taskId", "username", "userId");

CREATE INDEX IF NOT EXISTS "TheoryAssessmentAttempt_taskId_state_id_idx"
  ON "TheoryAssessmentAttempt"("taskId", "state", "id");

CREATE INDEX IF NOT EXISTS "TheoryAssessmentAttempt_taskId_startedAt_id_idx"
  ON "TheoryAssessmentAttempt"("taskId", "startedAt", "id");

CREATE INDEX IF NOT EXISTS "TheoryAssessmentAttempt_userId_state_endedAt_id_idx"
  ON "TheoryAssessmentAttempt"("userId", "state", "endedAt", "id");
