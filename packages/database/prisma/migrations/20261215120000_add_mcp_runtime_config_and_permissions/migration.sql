-- Additive migration for platform MCP runtime config and preset role MCP permissions.
CREATE TABLE IF NOT EXISTS "McpRuntimeConfig" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "agentPrompt" TEXT,
  "disabledTools" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "McpRuntimeConfig_pkey" PRIMARY KEY ("id")
);

INSERT INTO "McpRuntimeConfig" ("id", "enabled", "disabledTools")
VALUES ('default', true, '[]'::jsonb)
ON CONFLICT ("id") DO NOTHING;

-- Grant preset platform_admin full MCP management + usage permissions.
INSERT INTO "PlatformRolePermission" ("roleId", "permission")
SELECT r."id", p.permission
FROM "PlatformRole" r
CROSS JOIN (VALUES ('platform.mcp.use'), ('platform.mcp.manage')) AS p(permission)
WHERE r."preset" AND r."key" = 'platform_admin'
ON CONFLICT DO NOTHING;

-- Grant preset teacher, teaching_admin, range_author, range_admin MCP usage permission.
INSERT INTO "PlatformRolePermission" ("roleId", "permission")
SELECT r."id", 'platform.mcp.use'
FROM "PlatformRole" r
WHERE r."preset" AND r."key" IN ('teacher', 'teaching_admin', 'range_author', 'range_admin')
ON CONFLICT DO NOTHING;
