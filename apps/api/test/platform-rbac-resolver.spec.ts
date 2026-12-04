import { ForbiddenException } from '@nestjs/common';

import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const issuer = 'https://issuer.example/realms/cyber-range';

describe('enforced platform RBAC login', () => {
  const previousMode = process.env.PLATFORM_RBAC_MODE;
  const previousAuth = process.env.PLATFORM_AUTH_MODE;

  beforeEach(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
  });

  afterEach(() => {
    if (previousMode === undefined) delete process.env.PLATFORM_RBAC_MODE;
    else process.env.PLATFORM_RBAC_MODE = previousMode;
    if (previousAuth === undefined) delete process.env.PLATFORM_AUTH_MODE;
    else process.env.PLATFORM_AUTH_MODE = previousAuth;
  });

  it('lets a learner without a cloud workspace authenticate and does not call client-role resolution', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'learner', username: 'learner', passwordHash: '', cloudWorkspaceId: null, isPlatformManager: false,
      oidcIssuer: issuer, oidcSubject: 'learner-subject', role: 'user', status: 'active',
    });
    const identity = { resolve: jest.fn(), confirmActive: jest.fn().mockResolvedValue({ username: 'learner' }) };
    const prisma = {
      platformUser: { findUnique: jest.fn().mockResolvedValue({ ...await repository.getPlatformUserByOidcIdentity(issuer, 'learner-subject'),
        lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] }) },
      identityProvisioning: { findFirst: jest.fn().mockResolvedValue(null) },
      userRoleAssignment: { findMany: jest.fn().mockResolvedValue([{ role: { key: 'learner', permissions: [] }, scopeType: 'platform', scopeId: '' }]) },
    };
    const resolver = new OidcPrincipalResolver(repository, identity as never, prisma as never);

    const before = await repository.getPlatformUserByOidcIdentity(issuer, 'learner-subject');
    await expect(resolver.resolve({ issuer, subject: 'learner-subject' })).resolves.toMatchObject({
      id: 'learner', role: 'user', isPlatformManager: false, workspaceOptional: true,
    });
    expect(identity.resolve).not.toHaveBeenCalled();
    expect(await repository.getPlatformUserByOidcIdentity(issuer, 'learner-subject')).toEqual(before);
  });

  it('rejects an enabled account that has no platform role', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'nobody', username: 'nobody', passwordHash: '', cloudWorkspaceId: null,
      oidcIssuer: issuer, oidcSubject: 'nobody-subject', role: 'user', status: 'active',
    });
    const identity = { confirmActive: jest.fn().mockResolvedValue({ username: 'nobody' }) };
    const prisma = {
      platformUser: { findUnique: jest.fn().mockResolvedValue({ lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] }) },
      identityProvisioning: { findFirst: jest.fn().mockResolvedValue(null) },
      userRoleAssignment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const resolver = new OidcPrincipalResolver(repository, identity as never, prisma as never);
    await expect(resolver.resolve({ issuer, subject: 'nobody-subject' })).rejects.toBeInstanceOf(ForbiddenException);
  });
});
