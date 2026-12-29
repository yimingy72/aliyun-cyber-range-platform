import { randomUUID } from 'node:crypto';

import { runInSystemCloudWorkspaceScope } from '../../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../../src/auth/request-auth-context';
import type { PrismaService } from '../../src/database/prisma.service';

const ALLOWED_LOCAL_PG_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  'r12-postgres',
  'teaching-ci-postgres',
  'postgres',
]);

export function assertLocalTestDatabaseUrl(url: string, label = 'PostgreSQL test'): void {
  const host = new URL(url).hostname;
  if (!ALLOWED_LOCAL_PG_HOSTS.has(host)) {
    throw new Error(`${label} requires an isolated local PostgreSQL host (got ${host})`);
  }
}

export function createTestIdPrefix(tag: string) {
  const prefix = `${tag}-${randomUUID().slice(0, 8)}`;
  return { prefix, id: (name: string) => `${prefix}-${name}` };
}

export function makePlatformRequest(input: {
  userId: string;
  username?: string;
  role?: 'admin' | 'user';
  isPlatformManager?: boolean;
  cloudWorkspaceId?: string | null;
  permissions?: string[];
  rbacMode?: 'shadow' | 'enforce';
}): AuthenticatedPlatformRequest {
  return {
    headers: {},
    adminUser: {
      id: input.userId,
      username: input.username ?? input.userId,
      role: input.role ?? 'user',
      isPlatformManager: input.isPlatformManager ?? input.role === 'admin',
      cloudWorkspaceId: input.cloudWorkspaceId ?? null,
      permissions: input.permissions,
      rbacMode: input.rbacMode,
    },
    authContext: { source: 'web', oauthClientId: 'pg-test-fixture' },
  } as AuthenticatedPlatformRequest;
}

export async function seedTeachingWorkspaceAndUsers(
  db: PrismaService,
  opts: {
    workspaceId: string;
    provider?: 'alibaba_cloud' | 'openstack';
    accountUid?: string;
    teacherId?: string;
    adminId?: string;
    issuer?: string;
  },
) {
  const provider = opts.provider ?? 'alibaba_cloud';
  const accountUid = opts.accountUid ?? `acc-${opts.workspaceId.slice(-8)}`;
  return runInSystemCloudWorkspaceScope(async () => {
    const workspace = await db.cloudWorkspace.create({
      data: {
        id: opts.workspaceId,
        provider,
        accountUid,
        displayName: `Workspace ${opts.workspaceId}`,
      },
    });
    const users: Record<string, any> = {};
    if (opts.adminId) {
      users.admin = await db.platformUser.create({
        data: {
          id: opts.adminId,
          username: opts.adminId,
          loginUsername: opts.adminId,
          passwordHash: 'test-hash',
          role: 'admin',
          status: 'active',
          isPlatformManager: true,
          selectedCloudWorkspaceId: workspace.id,
          ...(opts.issuer ? { oidcIssuer: opts.issuer, oidcSubject: `${opts.adminId}-sub` } : {}),
        },
      });
    }
    if (opts.teacherId) {
      users.teacher = await db.platformUser.create({
        data: {
          id: opts.teacherId,
          username: opts.teacherId,
          loginUsername: opts.teacherId,
          passwordHash: 'test-hash',
          role: 'user',
          status: 'active',
          cloudWorkspaceId: workspace.id,
          ...(opts.issuer ? { oidcIssuer: opts.issuer, oidcSubject: `${opts.teacherId}-sub` } : {}),
        },
      });
    }
    return { workspace, users };
  });
}

export async function cleanupWorkspacesByIds(db: PrismaService, workspaceIds: string[], userIds: string[] = []) {
  await runInSystemCloudWorkspaceScope(async () => {
    if (workspaceIds.length) {
      await db.cloudWorkspace.deleteMany({ where: { id: { in: workspaceIds } } }).catch(() => undefined);
    }
    if (userIds.length) {
      await db.platformUser.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
    }
  });
}
