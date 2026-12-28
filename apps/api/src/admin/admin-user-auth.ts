import { randomBytes, scryptSync } from 'node:crypto';

import type { UserRole } from './admin.repository';

const PASSWORD_HASH_SCHEME = 'scrypt';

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

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString('base64url');
  const derivedKey = scryptSync(password, salt, 64).toString('base64url');

  return `${PASSWORD_HASH_SCHEME}.${salt}.${derivedKey}`;
}
