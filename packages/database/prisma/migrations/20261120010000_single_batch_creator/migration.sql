ALTER TABLE "SingleInstanceBatch" ADD COLUMN "creatorUserId" TEXT;

CREATE TRIGGER "SingleInstanceBatch_preserve_creator" BEFORE UPDATE OF "creatorUserId" ON "SingleInstanceBatch"
FOR EACH ROW EXECUTE FUNCTION "preserve_resource_creator"();
