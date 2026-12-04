ALTER TABLE "PlatformUser" ADD COLUMN "classDisabledByOperationId" TEXT, ADD COLUMN "email" TEXT;
ALTER TABLE "TeachingClass" ADD COLUMN "takeoverRequired" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "ClassIdentityOperation" (
 "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "classId" TEXT, "enrollmentId" TEXT,
 "classVersion" INTEGER, "accountVersion" INTEGER NOT NULL, "action" TEXT NOT NULL,
 "reason" TEXT NOT NULL, "issuer" TEXT NOT NULL, "subject" TEXT NOT NULL,
 "state" TEXT NOT NULL DEFAULT 'pending', "stage" TEXT NOT NULL DEFAULT 'intent',
 "ownershipConfirmed" BOOLEAN NOT NULL DEFAULT false, "executionToken" TEXT, "leaseExpiresAt" TIMESTAMP(3),
 "retryAt" TIMESTAMP(3), "attempts" INTEGER NOT NULL DEFAULT 0, "errorCode" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "ClassIdentityOperation_userId_accountVersion_action_key" ON "ClassIdentityOperation"("userId","accountVersion","action");
CREATE INDEX "ClassIdentityOperation_state_retryAt_leaseExpiresAt_idx" ON "ClassIdentityOperation"("state","retryAt","leaseExpiresAt");
CREATE INDEX "ClassIdentityOperation_userId_createdAt_idx" ON "ClassIdentityOperation"("userId","createdAt");
CREATE OR REPLACE FUNCTION enforce_class_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."code" IS DISTINCT FROM OLD."code" THEN RAISE EXCEPTION 'Class code is immutable' USING ERRCODE = '23514'; END IF;
 IF (NEW.name, NEW."expiresAt", NEW."deletedAt", NEW."cloudWorkspaceId", NEW."takeoverRequired") IS DISTINCT FROM
    (OLD.name, OLD."expiresAt", OLD."deletedAt", OLD."cloudWorkspaceId", OLD."takeoverRequired") THEN
   NEW."lifecycleVersion" := OLD."lifecycleVersion" + 1;
 ELSE NEW."lifecycleVersion" := GREATEST(OLD."lifecycleVersion", NEW."lifecycleVersion"); END IF;
 RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION enforce_account_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.id, NEW."oidcIssuer", NEW."oidcSubject") IS DISTINCT FROM (OLD.id, OLD."oidcIssuer", OLD."oidcSubject")
   AND (NEW.id IS DISTINCT FROM OLD.id OR OLD."oidcIssuer" IS NOT NULL OR OLD."oidcSubject" IS NOT NULL) THEN
   RAISE EXCEPTION 'Stable platform identity is immutable' USING ERRCODE = '23514';
 END IF;
 IF NEW."lifecycleType" <> 'class_managed' AND EXISTS (SELECT 1 FROM "ClassEnrollment" WHERE "userId" = OLD.id AND "removedAt" IS NULL AND NOT "legacyReviewRequired") THEN
   RAISE EXCEPTION 'Current learner enrollment must be closed before lifecycle conversion' USING ERRCODE = '23514';
 END IF;
 IF (NEW."lifecycleType", NEW.status, NEW."accessBlockReasons", NEW."cloudWorkspaceId", NEW."loginUsername", NEW."oidcIssuer", NEW."oidcSubject") IS DISTINCT FROM
   (OLD."lifecycleType", OLD.status, OLD."accessBlockReasons", OLD."cloudWorkspaceId", OLD."loginUsername", OLD."oidcIssuer", OLD."oidcSubject") THEN
   NEW."lifecycleVersion" := OLD."lifecycleVersion" + 1;
 ELSE NEW."lifecycleVersion" := GREATEST(OLD."lifecycleVersion", NEW."lifecycleVersion"); END IF;
 RETURN NEW;
END; $$;
