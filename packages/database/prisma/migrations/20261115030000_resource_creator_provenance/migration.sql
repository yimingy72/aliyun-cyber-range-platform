-- Preserve existing resource IDs, ownership and legacy creator strings. Historical creators remain unknown.
ALTER TABLE "PlatformImageAsset" ADD COLUMN "creatorUserId" TEXT;
ALTER TABLE "RangeTemplate" ADD COLUMN "creatorUserId" TEXT;
ALTER TABLE "RangeInstance" ADD COLUMN "creatorUserId" TEXT;
ALTER TABLE "ImageImportJob" ADD COLUMN "creatorUserId" TEXT;
ALTER TABLE "PackedImageArtifact" ADD COLUMN "creatorUserId" TEXT;

CREATE INDEX "PlatformImageAsset_cloudWorkspaceId_creatorUserId_createdAt_idx" ON "PlatformImageAsset"("cloudWorkspaceId", "creatorUserId", "createdAt");
CREATE INDEX "RangeTemplate_cloudWorkspaceId_creatorUserId_createdAt_idx" ON "RangeTemplate"("cloudWorkspaceId", "creatorUserId", "createdAt");
CREATE INDEX "RangeInstance_cloudWorkspaceId_creatorUserId_createdAt_idx" ON "RangeInstance"("cloudWorkspaceId", "creatorUserId", "createdAt");

-- Keep the initiating identity after edits, publication, background retries and account deletion.
CREATE FUNCTION "preserve_resource_creator"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."creatorUserId" IS DISTINCT FROM OLD."creatorUserId" THEN
    RAISE EXCEPTION 'Resource creator identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "PlatformImageAsset_preserve_creator" BEFORE UPDATE OF "creatorUserId" ON "PlatformImageAsset" FOR EACH ROW EXECUTE FUNCTION "preserve_resource_creator"();
CREATE TRIGGER "RangeTemplate_preserve_creator" BEFORE UPDATE OF "creatorUserId" ON "RangeTemplate" FOR EACH ROW EXECUTE FUNCTION "preserve_resource_creator"();
CREATE TRIGGER "RangeInstance_preserve_creator" BEFORE UPDATE OF "creatorUserId" ON "RangeInstance" FOR EACH ROW EXECUTE FUNCTION "preserve_resource_creator"();
CREATE TRIGGER "ImageImportJob_preserve_creator" BEFORE UPDATE OF "creatorUserId" ON "ImageImportJob" FOR EACH ROW EXECUTE FUNCTION "preserve_resource_creator"();
CREATE TRIGGER "PackedImageArtifact_preserve_creator" BEFORE UPDATE OF "creatorUserId" ON "PackedImageArtifact" FOR EACH ROW EXECUTE FUNCTION "preserve_resource_creator"();
