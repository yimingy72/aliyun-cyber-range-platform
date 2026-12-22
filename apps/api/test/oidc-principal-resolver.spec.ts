import { ForbiddenException, UnauthorizedException } from '@nestjs/common';

import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

describe('OidcPrincipalResolver', () => {
  it('resolves an active platform user from issuer and subject', async () => {
    const repository = createMemoryAdminRepository();
    const resolver = new OidcPrincipalResolver(repository);

    await repository.createPlatformUser({
      id: 'alice',
      username: 'alice',
      passwordHash: 'unused',
      oidcIssuer: 'https://issuer.example/realms/cyber-range',
      oidcSubject: 'alice-subject',
      role: 'user',
      status: 'active',
    });

    await expect(
      resolver.resolve({
        issuer: 'https://issuer.example/realms/cyber-range',
        subject: 'alice-subject',
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: 'alice',
        username: 'alice',
        role: 'user',
        status: 'active',
      }),
    );
  });

  it('rejects unknown or disabled OIDC identities', async () => {
    const repository = createMemoryAdminRepository();
    const resolver = new OidcPrincipalResolver(repository);

    await repository.createPlatformUser({
      id: 'bob',
      username: 'bob',
      passwordHash: 'unused',
      oidcIssuer: 'https://issuer.example/realms/cyber-range',
      oidcSubject: 'bob-subject',
      role: 'user',
      status: 'disabled',
    });

    await expect(
      resolver.resolve({
        issuer: 'https://issuer.example/realms/cyber-range',
        subject: 'missing-subject',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    await expect(
      resolver.resolve({
        issuer: 'https://issuer.example/realms/cyber-range',
        subject: 'bob-subject',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('enforces platform RBAC login: allows workspace-optional learners and rejects roleless users', async () => {
    const previousMode = process.env.PLATFORM_RBAC_MODE;
    const previousAuth = process.env.PLATFORM_AUTH_MODE;
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    try {
      const issuer = 'https://issuer.example/realms/cyber-range';
      const repository = createMemoryAdminRepository();
      await repository.createPlatformUser({
        id: 'learner', username: 'learner', passwordHash: '', cloudWorkspaceId: null, isPlatformManager: false,
        oidcIssuer: issuer, oidcSubject: 'learner-subject', role: 'user', status: 'active',
      });
      await repository.createPlatformUser({
        id: 'nobody', username: 'nobody', passwordHash: '', cloudWorkspaceId: null,
        oidcIssuer: issuer, oidcSubject: 'nobody-subject', role: 'user', status: 'active',
      });
      const identity = { resolve: jest.fn(), confirmActive: jest.fn().mockResolvedValue({ username: 'learner' }) };
      const learnerRow = await repository.getPlatformUserByOidcIdentity(issuer, 'learner-subject');
      const prisma = {
        platformUser: {
          findUnique: jest.fn()
            .mockResolvedValueOnce({ ...learnerRow, lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] })
            .mockResolvedValueOnce({ lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] }),
        },
        identityProvisioning: { findFirst: jest.fn().mockResolvedValue(null) },
        userRoleAssignment: {
          findMany: jest.fn()
            .mockResolvedValueOnce([{ role: { key: 'learner', permissions: [] }, scopeType: 'platform', scopeId: '' }])
            .mockResolvedValueOnce([]),
        },
      };
      const resolver = new OidcPrincipalResolver(repository, identity as never, prisma as never);

      await expect(resolver.resolve({ issuer, subject: 'learner-subject' })).resolves.toMatchObject({
        id: 'learner', role: 'user', isPlatformManager: false, workspaceOptional: true,
      });
      expect(identity.resolve).not.toHaveBeenCalled();
      await expect(resolver.resolve({ issuer, subject: 'nobody-subject' })).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      if (previousMode === undefined) delete process.env.PLATFORM_RBAC_MODE;
      else process.env.PLATFORM_RBAC_MODE = previousMode;
      if (previousAuth === undefined) delete process.env.PLATFORM_AUTH_MODE;
      else process.env.PLATFORM_AUTH_MODE = previousAuth;
    }
  });
});
