CREATE TABLE "TeachingEnvironmentRebuild" (
    "id" TEXT PRIMARY KEY, "cloudWorkspaceId" TEXT NOT NULL REFERENCES "CloudWorkspace"("id"),
    "classId" TEXT NOT NULL, "taskId" TEXT NOT NULL, "attemptId" TEXT NOT NULL REFERENCES "TheoryAssessmentAttempt"("id"),
    "paperItemId" TEXT NOT NULL REFERENCES "TheoryPaperItem"("id"), "learnerId" TEXT NOT NULL, "actorId" TEXT NOT NULL,
    "oldInstanceId" TEXT NOT NULL UNIQUE REFERENCES "RangeInstance"("id") ON DELETE RESTRICT,
    "destroyJobId" TEXT NOT NULL UNIQUE REFERENCES "ProvisionJob"("id") ON DELETE RESTRICT,
    "newInstanceId" TEXT UNIQUE REFERENCES "RangeInstance"("id") ON DELETE RESTRICT,
    "createJobId" TEXT UNIQUE REFERENCES "ProvisionJob"("id") ON DELETE RESTRICT,
    "expectedVersion" TIMESTAMP(3) NOT NULL, "deadline" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'waiting', "nextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK ("state" IN ('waiting','created','cancelled','needs_review')),
    CHECK (("state" = 'created') = ("newInstanceId" IS NOT NULL)),
    CHECK (("newInstanceId" IS NULL) = ("createJobId" IS NULL)), CHECK ("newInstanceId" <> "oldInstanceId")
);
CREATE INDEX "TeachingEnvironmentRebuild_state_nextCheckAt_idx" ON "TeachingEnvironmentRebuild"("state", "nextCheckAt");
CREATE INDEX "TeachingEnvironmentRebuild_cloudWorkspaceId_learnerId_taskI_idx" ON "TeachingEnvironmentRebuild"("cloudWorkspaceId", "learnerId", "taskId", "state");
