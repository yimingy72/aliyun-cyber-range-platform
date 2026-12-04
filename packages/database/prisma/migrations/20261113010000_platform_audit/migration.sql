CREATE TABLE "PlatformAuditEvent" (
  "id" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "source" "OperationSource" NOT NULL,
  "oauthClientId" TEXT,
  "action" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "changes" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlatformAuditEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PlatformAuditEvent_actorUserId_createdAt_idx" ON "PlatformAuditEvent"("actorUserId", "createdAt");
CREATE INDEX "PlatformAuditEvent_targetType_targetId_createdAt_idx" ON "PlatformAuditEvent"("targetType", "targetId", "createdAt");
CREATE INDEX "PlatformAuditEvent_createdAt_id_idx" ON "PlatformAuditEvent"("createdAt", "id");
