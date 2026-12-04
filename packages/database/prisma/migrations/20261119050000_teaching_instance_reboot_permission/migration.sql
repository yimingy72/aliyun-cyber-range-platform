INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT id, 'teaching.instance.reboot' FROM "PlatformRole"
WHERE key IN ('teacher', 'teaching_admin', 'platform_admin') ON CONFLICT DO NOTHING;
