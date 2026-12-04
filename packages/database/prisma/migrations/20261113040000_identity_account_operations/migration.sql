ALTER TABLE "PlatformRole" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "PlatformUser"
  ADD COLUMN "identitySyncVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "identityProfileVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "credentialVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "identityActiveOperationId" TEXT,
  ADD COLUMN "identityDisabledByOperationId" TEXT;

CREATE TABLE "IdentityAccountOperation" (
  "id" TEXT NOT NULL,
  "actorUserId" TEXT NOT NULL,
  "targetUserId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'queued',
  "stage" TEXT NOT NULL DEFAULT 'intent',
  "requestHash" TEXT NOT NULL,
  "requestData" JSONB NOT NULL,
  "issuer" TEXT NOT NULL,
  "externalSubject" TEXT,
  "accountVersion" INTEGER,
  "credentialVersion" INTEGER,
  "errorCode" TEXT,
  "executionToken" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "encryptedCredential" TEXT,
  "credentialExpiresAt" TIMESTAMP(3),
  "credentialClaimedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "IdentityAccountOperation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "IdentityAccountOperation_targetUserId_createdAt_idx" ON "IdentityAccountOperation"("targetUserId", "createdAt");
CREATE INDEX "IdentityAccountOperation_actorUserId_createdAt_idx" ON "IdentityAccountOperation"("actorUserId", "createdAt");
CREATE INDEX "IdentityAccountOperation_state_leaseExpiresAt_idx" ON "IdentityAccountOperation"("state", "leaseExpiresAt");
CREATE INDEX "IdentityAccountOperation_credentialExpiresAt_idx" ON "IdentityAccountOperation"("credentialExpiresAt");
