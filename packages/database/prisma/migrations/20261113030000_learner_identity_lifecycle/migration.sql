-- Preserve every existing id, subject, enrollment and resource owner. A historical user role is not evidence of learner lifecycle.
ALTER TABLE "ImportBatch" ADD COLUMN "identityVersion" INTEGER NOT NULL DEFAULT 0;
CREATE TYPE "AccountLifecycle" AS ENUM ('staff', 'class_managed', 'legacy_review');
ALTER TABLE "PlatformUser"
  ADD COLUMN "lifecycleType" "AccountLifecycle" NOT NULL DEFAULT 'staff',
  ADD COLUMN "lifecycleVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "lifecycleReviewReason" TEXT,
  ADD COLUMN "accessBlockReasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "TeachingClass"
  ADD COLUMN "code" TEXT,
  ADD COLUMN "expiresAt" TIMESTAMP(3),
  ADD COLUMN "lifecycleVersion" INTEGER NOT NULL DEFAULT 1;
-- This is a public locator, not an identity or a change to the legacy class id.
UPDATE "TeachingClass" SET "code" = 'legacy-' || "id";
ALTER TABLE "TeachingClass" ALTER COLUMN "code" SET NOT NULL;
CREATE UNIQUE INDEX "TeachingClass_code_key" ON "TeachingClass"("code");
ALTER TABLE "ClassEnrollment"
  ADD COLUMN "id" TEXT,
  ADD COLUMN "legacyReviewRequired" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "username" TEXT,
  ADD COLUMN "normalizedUsername" TEXT,
  ADD COLUMN "aliasVersion" INTEGER NOT NULL DEFAULT 1;
UPDATE "ClassEnrollment" SET "id" = 'legacy-' || md5("classId" || E'\n' || "userId");
ALTER TABLE "ClassEnrollment" ALTER COLUMN "id" SET NOT NULL, ALTER COLUMN "legacyReviewRequired" SET DEFAULT false;
ALTER TABLE "ClassEnrollment" DROP CONSTRAINT "ClassEnrollment_pkey";
ALTER TABLE "ClassEnrollment" ADD CONSTRAINT "ClassEnrollment_pkey" PRIMARY KEY ("id");
CREATE INDEX "ClassEnrollment_classId_userId_idx" ON "ClassEnrollment"("classId", "userId");
CREATE INDEX "ClassEnrollment_normalizedUsername_removedAt_idx" ON "ClassEnrollment"("normalizedUsername", "removedAt");

-- Existing learner grants or unexplained enrollment histories require explicit administrator review.
-- Clear staff-only identities keep their original legitimate access, including legacy role=user authors.
UPDATE "PlatformUser" u SET "lifecycleType" = 'legacy_review', "lifecycleReviewReason" = CASE
  WHEN (SELECT count(*) FROM "ClassEnrollment" e WHERE e."userId" = u.id AND e."removedAt" IS NULL) > 1 THEN 'legacy_multiple_current_classes'
  WHEN NOT EXISTS (SELECT 1 FROM "ClassEnrollment" e WHERE e."userId" = u.id AND e."removedAt" IS NULL) THEN 'legacy_learner_without_current_class'
  ELSE 'legacy_learner_identity_requires_review' END
WHERE EXISTS (SELECT 1 FROM "UserRoleAssignment" a JOIN "PlatformRole" r ON r.id = a."roleId" WHERE a."userId" = u.id AND r.key = 'learner')
   OR (EXISTS (SELECT 1 FROM "ClassEnrollment" e WHERE e."userId" = u.id)
       AND u.role <> 'admin' AND NOT u."isPlatformManager"
       AND NOT EXISTS (SELECT 1 FROM "UserRoleAssignment" a JOIN "PlatformRole" r ON r.id = a."roleId" WHERE a."userId" = u.id AND r.key <> 'learner'));
-- No alias, current class, workspace or expiration is guessed during migration. Old records stay intact for review.
CREATE UNIQUE INDEX "ClassEnrollment_one_current_user" ON "ClassEnrollment"("userId") WHERE "removedAt" IS NULL AND NOT "legacyReviewRequired";
CREATE UNIQUE INDEX "ClassEnrollment_class_normalized_alias" ON "ClassEnrollment"("classId", "normalizedUsername") WHERE "removedAt" IS NULL AND NOT "legacyReviewRequired";
ALTER TABLE "ClassEnrollment" ADD CONSTRAINT "ClassEnrollment_current_alias_required" CHECK (
  "legacyReviewRequired" OR "removedAt" IS NOT NULL OR ("username" IS NOT NULL AND "normalizedUsername" IS NOT NULL
    AND "normalizedUsername" ~ '^[a-z0-9._@-]{1,64}$'
    AND "normalizedUsername" = lower(btrim(normalize("username", NFKC)) COLLATE "C")));

CREATE FUNCTION enforce_learner_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account "PlatformUser"%ROWTYPE; target "TeachingClass"%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."username", NEW."normalizedUsername", NEW."removedAt") IS DISTINCT FROM
      (OLD."username", OLD."normalizedUsername", OLD."removedAt") THEN
    NEW."aliasVersion" := OLD."aliasVersion" + 1;
  ELSIF TG_OP = 'UPDATE' THEN NEW."aliasVersion" := OLD."aliasVersion";
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id, NEW."userId", NEW."classId") IS DISTINCT FROM (OLD.id, OLD."userId", OLD."classId") THEN
    RAISE EXCEPTION 'Enrollment identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."removedAt" IS NOT NULL AND (NEW."removedAt", NEW."username", NEW."normalizedUsername", NEW."legacyReviewRequired") IS DISTINCT FROM
      (OLD."removedAt", OLD."username", OLD."normalizedUsername", OLD."legacyReviewRequired") THEN
    RAISE EXCEPTION 'Closed enrollment is immutable; re-enrollment requires a new record' USING ERRCODE = '23514';
  END IF;
  IF NEW."removedAt" IS NULL AND NOT NEW."legacyReviewRequired" THEN
    SELECT * INTO account FROM "PlatformUser" WHERE id = NEW."userId" FOR SHARE;
    SELECT * INTO target FROM "TeachingClass" WHERE id = NEW."classId" FOR SHARE;
    IF account."lifecycleType" <> 'class_managed' OR account."cloudWorkspaceId" IS NULL
       OR target."cloudWorkspaceId" IS DISTINCT FROM account."cloudWorkspaceId" OR target."deletedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'Current learner class must match class-managed account fixed workspace' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ClassEnrollment_learner_identity" BEFORE INSERT OR UPDATE ON "ClassEnrollment" FOR EACH ROW EXECUTE FUNCTION enforce_learner_enrollment();
CREATE FUNCTION enforce_class_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."code" IS DISTINCT FROM OLD."code" THEN RAISE EXCEPTION 'Class code is immutable' USING ERRCODE = '23514'; END IF;
  IF (NEW."expiresAt", NEW."deletedAt", NEW."cloudWorkspaceId") IS DISTINCT FROM (OLD."expiresAt", OLD."deletedAt", OLD."cloudWorkspaceId") THEN
    NEW."lifecycleVersion" := OLD."lifecycleVersion" + 1;
  ELSE NEW."lifecycleVersion" := OLD."lifecycleVersion";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "TeachingClass_lifecycle" BEFORE UPDATE ON "TeachingClass" FOR EACH ROW EXECUTE FUNCTION enforce_class_lifecycle();
CREATE FUNCTION enforce_account_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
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
  ELSE NEW."lifecycleVersion" := OLD."lifecycleVersion";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PlatformUser_lifecycle" BEFORE UPDATE ON "PlatformUser" FOR EACH ROW EXECUTE FUNCTION enforce_account_lifecycle();

CREATE TABLE "LearnerLoginContext" (
  "tokenHash" TEXT PRIMARY KEY, "stateHash" TEXT NOT NULL, "codeChallenge" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "PlatformUser"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "classId" TEXT NOT NULL, "normalizedUsername" TEXT NOT NULL, "aliasVersion" INTEGER NOT NULL, "enrollmentId" TEXT NOT NULL,
  "accountVersion" INTEGER NOT NULL, "classVersion" INTEGER NOT NULL,
  "issuer" TEXT NOT NULL, "subject" TEXT NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "LearnerLoginContext_expiresAt_idx" ON "LearnerLoginContext"("expiresAt");
CREATE TABLE "LearnerAuthRateLimit" ("key" TEXT PRIMARY KEY, "count" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL);
CREATE INDEX "LearnerAuthRateLimit_expiresAt_idx" ON "LearnerAuthRateLimit"("expiresAt");
