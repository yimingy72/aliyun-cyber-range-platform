INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT id, 'teaching.billing.read' FROM "PlatformRole"
WHERE key = 'platform_admin' AND preset = true ON CONFLICT DO NOTHING;
