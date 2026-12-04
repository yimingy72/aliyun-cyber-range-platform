INSERT INTO "PlatformRole" (id, key, name, description, preset, "createdAt", "updatedAt")
VALUES ('role-range-admin', 'range_admin', '靶场管理员', '在授权云账号内查看实例、维护班级编排节点并协助学员连接靶机', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT (key) DO NOTHING;

INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT r.id, p.permission FROM "PlatformRole" r
CROSS JOIN (VALUES ('teaching.instance.read_credentials'), ('teaching.instance.open_vnc')) p(permission)
WHERE r.preset AND r.key IN ('teacher', 'platform_admin') ON CONFLICT DO NOTHING;

INSERT INTO "PlatformRolePermission" ("roleId", permission)
SELECT r.id, p.permission FROM "PlatformRole" r
CROSS JOIN (VALUES ('module.workbench.access'), ('module.range.access'), ('account.self.read'),
  ('range.instance.read'), ('range.instance.read_all'), ('range.orchestration.read'), ('range.orchestration.read_all'),
  ('range.orchestration.control'), ('range.orchestration.class_node_power_all'),
  ('range.credentials.class_read_all'), ('range.credentials.class_vnc_all')) p(permission)
WHERE r.preset AND r.key IN ('range_admin', 'platform_admin') ON CONFLICT DO NOTHING;
