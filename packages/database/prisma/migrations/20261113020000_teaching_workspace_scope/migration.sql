-- Historical classes and import batches remain unbound until explicitly reviewed.
ALTER TABLE "TeachingClass" ADD COLUMN "cloudWorkspaceId" TEXT;
ALTER TABLE "ImportBatch" ADD COLUMN "cloudWorkspaceId" TEXT;
CREATE INDEX "TeachingClass_cloudWorkspaceId_deletedAt_createdAt_idx" ON "TeachingClass"("cloudWorkspaceId", "deletedAt", "createdAt");
CREATE INDEX "ImportBatch_cloudWorkspaceId_createdAt_idx" ON "ImportBatch"("cloudWorkspaceId", "createdAt");
ALTER TABLE "TeachingClass" ADD CONSTRAINT "TeachingClass_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION enforce_teaching_workspace_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."cloudWorkspaceId" IS NOT NULL AND NEW."cloudWorkspaceId" IS DISTINCT FROM OLD."cloudWorkspaceId" THEN
    RAISE EXCEPTION 'Teaching workspace binding is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "TeachingClass_immutable_workspace" BEFORE UPDATE OF "cloudWorkspaceId" ON "TeachingClass" FOR EACH ROW EXECUTE FUNCTION enforce_teaching_workspace_binding();
CREATE TRIGGER "ImportBatch_immutable_workspace" BEFORE UPDATE OF "cloudWorkspaceId" ON "ImportBatch" FOR EACH ROW EXECUTE FUNCTION enforce_teaching_workspace_binding();
-- Administrators may explicitly adopt a previously unbound identity once; existing homes stay fixed.
DROP TRIGGER "PlatformUser_workspace_immutable" ON "PlatformUser";
CREATE TRIGGER "PlatformUser_workspace_immutable" BEFORE UPDATE OF "cloudWorkspaceId" ON "PlatformUser" FOR EACH ROW EXECUTE FUNCTION enforce_teaching_workspace_binding();

CREATE FUNCTION enforce_teaching_workspace_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target "CloudWorkspace"%ROWTYPE;
BEGIN
  IF NEW."cloudWorkspaceId" IS NOT NULL THEN
    SELECT * INTO target FROM "CloudWorkspace" WHERE id = NEW."cloudWorkspaceId" FOR SHARE;
    IF NOT FOUND OR target."archivedAt" IS NOT NULL OR target."isReadOnly" OR target."accountUid" IS NULL THEN
      RAISE EXCEPTION 'Teaching workspace is unavailable or read-only' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "TeachingClass_workspace_admission" BEFORE INSERT OR UPDATE OF "cloudWorkspaceId" ON "TeachingClass" FOR EACH ROW EXECUTE FUNCTION enforce_teaching_workspace_admission();
CREATE TRIGGER "ImportBatch_workspace_admission" BEFORE INSERT OR UPDATE OF "cloudWorkspaceId" ON "ImportBatch" FOR EACH ROW EXECUTE FUNCTION enforce_teaching_workspace_admission();
