ALTER TABLE "ImportBatch" ADD COLUMN "classId" TEXT, ADD COLUMN "requestHash" TEXT, ADD COLUMN "confirmedAt" TIMESTAMP(3), ADD COLUMN "stoppedAt" TIMESTAMP(3), ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "ImportRow" ADD COLUMN "normalizedUsername" TEXT, ADD COLUMN "passwordSource" TEXT, ADD COLUMN "identityOperationId" TEXT;
CREATE INDEX "ImportBatch_identityVersion_createdAt_idx" ON "ImportBatch"("identityVersion", "createdAt");
CREATE INDEX "ImportBatch_classId_createdAt_idx" ON "ImportBatch"("classId", "createdAt");
CREATE UNIQUE INDEX "ImportRow_identityOperationId_key" ON "ImportRow"("identityOperationId");
ALTER TABLE "ImportRow" ADD CONSTRAINT "ImportRow_identityOperationId_fkey" FOREIGN KEY ("identityOperationId") REFERENCES "IdentityAccountOperation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
