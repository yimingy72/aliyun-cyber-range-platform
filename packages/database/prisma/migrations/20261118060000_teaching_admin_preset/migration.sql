INSERT INTO "PlatformRole" (id, key, name, description, preset, "createdAt", "updatedAt")
VALUES ('role-teaching-admin', 'teaching_admin', '教学管理员', '管理固定范围内的普通教师、班级和学员', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT (key) DO NOTHING;

INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT administrator.id, permission
FROM "PlatformRole" administrator
CROSS JOIN (
  SELECT permission FROM "PlatformRolePermission" WHERE "roleId" = 'role-teacher'
  UNION SELECT 'teaching.class.scope_all'
  UNION SELECT 'teaching.teacher.manage'
) teacher_permissions
WHERE administrator.key IN ('teaching_admin', 'platform_admin')
  AND permission <> 'module.assessment.access'
ON CONFLICT DO NOTHING;
