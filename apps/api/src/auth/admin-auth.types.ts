import type { UserRole } from '../admin/admin.repository';

export type SessionUserProfile = {
  id: string;
  username: string;
  role: UserRole;
  cloudWorkspaceId?: string | null;
  isPlatformManager?: boolean;
  selectedCloudWorkspaceId?: string | null;
  rbacMode?: 'enforce';
  permissions?: readonly string[];
};
