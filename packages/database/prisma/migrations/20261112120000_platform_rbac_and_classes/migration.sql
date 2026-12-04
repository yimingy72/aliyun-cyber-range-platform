-- Platform RBAC, class membership, and import state.
-- Existing PlatformUser ids, OIDC bindings, home workspaces, and resource owners stay in place.
-- Database role/isPlatformManager is only a projection. Keycloak-verified reconciliation must run before PLATFORM_RBAC_MODE=enforce.

ALTER TABLE "PlatformUser" ADD COLUMN "displayName" TEXT;
ALTER TABLE "PlatformUser" ADD COLUMN "studentNo" TEXT;
CREATE UNIQUE INDEX "PlatformUser_studentNo_key" ON "PlatformUser"("studentNo");

CREATE TYPE "AccessScopeType" AS ENUM ('platform', 'workspace', 'class');
CREATE TYPE "RoleAssignmentStatus" AS ENUM ('active', 'revoked');
CREATE TYPE "ImportRowAction" AS ENUM ('create', 'reuse', 'skip', 'conflict');
CREATE TYPE "ImportRowStatus" AS ENUM ('preview', 'pending', 'completed', 'failed');

CREATE TABLE "PlatformRole" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "preset" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PlatformRole_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlatformRole_key_key" ON "PlatformRole"("key");

CREATE TABLE "PlatformRolePermission" (
    "roleId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    CONSTRAINT "PlatformRolePermission_pkey" PRIMARY KEY ("roleId","permission")
);

CREATE TABLE "UserRoleAssignment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "scopeType" "AccessScopeType" NOT NULL,
    "scopeId" TEXT NOT NULL DEFAULT '',
    "status" "RoleAssignmentStatus" NOT NULL DEFAULT 'active',
    "grantedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    CONSTRAINT "UserRoleAssignment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UserRoleAssignment_userId_roleId_scopeType_scopeId_key" ON "UserRoleAssignment"("userId", "roleId", "scopeType", "scopeId");
CREATE INDEX "UserRoleAssignment_userId_status_idx" ON "UserRoleAssignment"("userId", "status");

CREATE TABLE "WorkspaceMembership" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cloudWorkspaceId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkspaceMembership_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WorkspaceMembership_userId_cloudWorkspaceId_key" ON "WorkspaceMembership"("userId", "cloudWorkspaceId");
CREATE INDEX "WorkspaceMembership_cloudWorkspaceId_idx" ON "WorkspaceMembership"("cloudWorkspaceId");

CREATE TABLE "TeachingClass" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TeachingClass_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TeachingClass_deletedAt_createdAt_idx" ON "TeachingClass"("deletedAt", "createdAt");

CREATE TABLE "ClassTeacher" (
    "classId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ClassTeacher_pkey" PRIMARY KEY ("classId","userId")
);
CREATE INDEX "ClassTeacher_userId_idx" ON "ClassTeacher"("userId");

CREATE TABLE "ClassEnrollment" (
    "classId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),
    CONSTRAINT "ClassEnrollment_pkey" PRIMARY KEY ("classId","userId")
);
CREATE INDEX "ClassEnrollment_userId_removedAt_idx" ON "ClassEnrollment"("userId", "removedAt");

CREATE TABLE "ImportBatch" (
    "id" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImportBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ImportBatch_actorUserId_createdAt_idx" ON "ImportBatch"("actorUserId", "createdAt");

CREATE TABLE "ImportRow" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "lineNumber" INTEGER NOT NULL,
    "username" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "studentNo" TEXT,
    "classId" TEXT,
    "action" "ImportRowAction" NOT NULL,
    "status" "ImportRowStatus" NOT NULL,
    "externalSubject" TEXT,
    "platformUserId" TEXT,
    "errorCode" TEXT,
    CONSTRAINT "ImportRow_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ImportRow_batchId_operationKey_key" ON "ImportRow"("batchId", "operationKey");
CREATE INDEX "ImportRow_batchId_status_idx" ON "ImportRow"("batchId", "status");

CREATE TABLE "IdentityProvisioning" (
    "id" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "externalSubject" TEXT,
    "platformUserId" TEXT,
    "phase" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "IdentityProvisioning_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "IdentityProvisioning_operationKey_key" ON "IdentityProvisioning"("operationKey");
CREATE INDEX "IdentityProvisioning_platformUserId_phase_idx" ON "IdentityProvisioning"("platformUserId", "phase");
CREATE INDEX "IdentityProvisioning_username_idx" ON "IdentityProvisioning"("username");

ALTER TABLE "PlatformRolePermission" ADD CONSTRAINT "PlatformRolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "PlatformRole"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserRoleAssignment" ADD CONSTRAINT "UserRoleAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "UserRoleAssignment" ADD CONSTRAINT "UserRoleAssignment_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "PlatformRole"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WorkspaceMembership" ADD CONSTRAINT "WorkspaceMembership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WorkspaceMembership" ADD CONSTRAINT "WorkspaceMembership_cloudWorkspaceId_fkey" FOREIGN KEY ("cloudWorkspaceId") REFERENCES "CloudWorkspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TeachingClass" ADD CONSTRAINT "TeachingClass_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClassTeacher" ADD CONSTRAINT "ClassTeacher_classId_fkey" FOREIGN KEY ("classId") REFERENCES "TeachingClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClassTeacher" ADD CONSTRAINT "ClassTeacher_userId_fkey" FOREIGN KEY ("userId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClassEnrollment" ADD CONSTRAINT "ClassEnrollment_classId_fkey" FOREIGN KEY ("classId") REFERENCES "TeachingClass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ClassEnrollment" ADD CONSTRAINT "ClassEnrollment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportRow" ADD CONSTRAINT "ImportRow_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ImportBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "PlatformRole" ("id", "key", "name", "description", "preset", "createdAt", "updatedAt") VALUES
    ('role-platform-admin', 'platform_admin', '平台管理员', '平台账号、班级、基础配置和各模块管理', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('role-teacher', 'teacher', '老师', '所绑定班级的教学管理', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('role-range-author', 'range_author', '靶场制作者', '已授权工作空间内的既有靶场能力', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
    ('role-learner', 'learner', '学员', '本人的考核、练习和已发布成绩', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

INSERT INTO "PlatformRolePermission" ("roleId", "permission") VALUES
    ('role-platform-admin', 'module.workbench.access'),
    ('role-platform-admin', 'module.range.access'),
    ('role-platform-admin', 'module.teaching.access'),
    ('role-platform-admin', 'module.assessment.access'),
    ('role-platform-admin', 'platform.settings.manage'),
    ('role-platform-admin', 'iam.user.read'),
    ('role-platform-admin', 'iam.user.create_learner'),
    ('role-platform-admin', 'iam.user.provision'),
    ('role-platform-admin', 'iam.role.assign'),
    ('role-platform-admin', 'iam.user.disable'),
    ('role-platform-admin', 'teaching.class.manage'),
    ('role-platform-admin', 'teaching.class.read'),
    ('role-teacher', 'module.workbench.access'),
    ('role-teacher', 'module.teaching.access'),
    ('role-teacher', 'module.assessment.access'),
    ('role-teacher', 'iam.user.create_learner'),
    ('role-teacher', 'teaching.class.manage'),
    ('role-teacher', 'teaching.class.read'),
    ('role-range-author', 'module.workbench.access'),
    ('role-range-author', 'module.range.access'),
    ('role-learner', 'module.assessment.access');

INSERT INTO "UserRoleAssignment" ("id", "userId", "roleId", "scopeType", "scopeId", "status", "createdAt")
SELECT 'legacy-admin-' || "id", "id", 'role-platform-admin', 'platform', '', 'active', CURRENT_TIMESTAMP
FROM "PlatformUser"
WHERE status = 'active' AND (role = 'admin' OR "isPlatformManager" = TRUE)
ON CONFLICT ("userId", "roleId", "scopeType", "scopeId") DO NOTHING;

INSERT INTO "UserRoleAssignment" ("id", "userId", "roleId", "scopeType", "scopeId", "status", "createdAt")
SELECT 'legacy-author-' || "id", "id", 'role-range-author', 'workspace', "cloudWorkspaceId", 'active', CURRENT_TIMESTAMP
FROM "PlatformUser"
WHERE status = 'active' AND role = 'user' AND "isPlatformManager" = FALSE AND "cloudWorkspaceId" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "CloudWorkspace" workspace WHERE workspace.id = "PlatformUser"."cloudWorkspaceId")
ON CONFLICT ("userId", "roleId", "scopeType", "scopeId") DO NOTHING;

INSERT INTO "WorkspaceMembership" ("id", "userId", "cloudWorkspaceId", "source", "createdAt")
SELECT 'legacy-member-' || "id", "id", "cloudWorkspaceId", 'database_home', CURRENT_TIMESTAMP
FROM "PlatformUser"
WHERE "cloudWorkspaceId" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "CloudWorkspace" workspace WHERE workspace.id = "PlatformUser"."cloudWorkspaceId")
ON CONFLICT ("userId", "cloudWorkspaceId") DO NOTHING;
