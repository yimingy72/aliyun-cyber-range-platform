CREATE TABLE "LearnerPasswordResetBatch" (
  "id" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LearnerPasswordResetBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LearnerPasswordResetBatch_actorUserId_createdAt_idx" ON "LearnerPasswordResetBatch"("actorUserId", "createdAt");
ALTER TABLE "IdentityAccountOperation" ADD COLUMN "passwordResetBatchId" TEXT;
CREATE INDEX "IdentityAccountOperation_passwordResetBatchId_createdAt_id_idx" ON "IdentityAccountOperation"("passwordResetBatchId", "createdAt", "id");
ALTER TABLE "IdentityAccountOperation" ADD CONSTRAINT "IdentityAccountOperation_passwordResetBatchId_fkey" FOREIGN KEY ("passwordResetBatchId") REFERENCES "LearnerPasswordResetBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
