ALTER TABLE "TheoryQuestionVersion" ADD COLUMN "templateSource" JSONB,
  ADD COLUMN "visibleNodes" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT "TheoryQuestionVersion_one_environment" CHECK ("templateSource" IS NULL OR (type = 'practical' AND "imageSource" IS NULL AND cardinality(ports) = 0));
INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT id, 'teaching.template.use' FROM "PlatformRole" WHERE key IN ('platform_admin', 'teacher', 'teaching_admin') ON CONFLICT DO NOTHING;
