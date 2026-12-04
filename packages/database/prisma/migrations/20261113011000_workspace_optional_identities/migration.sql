-- Learners and teachers are valid platform identities without a cloud home.
-- Keep the legacy manager rule; business access is independently checked by RBAC.
ALTER TABLE "PlatformUser" DROP CONSTRAINT "PlatformUser_manager_workspace_check";
ALTER TABLE "PlatformUser" ADD CONSTRAINT "PlatformUser_manager_workspace_check"
  CHECK (NOT "isPlatformManager" OR "cloudWorkspaceId" IS NULL);
