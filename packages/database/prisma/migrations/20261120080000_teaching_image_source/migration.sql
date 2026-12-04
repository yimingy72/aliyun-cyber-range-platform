ALTER TABLE "TheoryQuestionVersion" ADD COLUMN "imageSource" JSONB,
  ADD COLUMN "ports" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT id, 'teaching.image.use' FROM "PlatformRole" WHERE key IN ('platform_admin', 'teacher', 'teaching_admin')
ON CONFLICT DO NOTHING;
