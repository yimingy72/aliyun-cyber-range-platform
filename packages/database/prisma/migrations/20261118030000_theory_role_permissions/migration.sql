-- Only shipped preset roles acquire the new feature grants. Preserve all custom assignments.
INSERT INTO "PlatformRolePermission" ("roleId", "permission")
SELECT r."id", p.permission FROM "PlatformRole" r CROSS JOIN (VALUES
  ('teaching.question.read'), ('teaching.question.manage'), ('teaching.paper.read'), ('teaching.paper.manage'),
  ('teaching.task.read'), ('teaching.task.manage'), ('teaching.grade.read'), ('teaching.grade.publish')
) AS p(permission) WHERE r."preset" AND r."key" IN ('platform_admin', 'teacher')
ON CONFLICT DO NOTHING;
INSERT INTO "PlatformRolePermission" ("roleId", "permission")
SELECT r."id", p.permission FROM "PlatformRole" r CROSS JOIN (VALUES
  ('account.self.read'), ('module.assessment.access'), ('learning.task.participate')
) AS p(permission) WHERE r."preset" AND r."key" IN ('platform_admin', 'learner')
ON CONFLICT DO NOTHING;
DELETE FROM "PlatformRolePermission" p USING "PlatformRole" r
WHERE r."id" = p."roleId" AND r."preset" AND r."key" = 'teacher' AND p."permission" = 'module.assessment.access';
UPDATE "PlatformRole" SET "description" = '本人账号、参加考核和查看已发布成绩' WHERE "preset" AND "key" = 'learner';
