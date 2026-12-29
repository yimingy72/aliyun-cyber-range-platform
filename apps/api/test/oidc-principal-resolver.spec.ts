import { ForbiddenException, UnauthorizedException } from '@nestjs/common';

import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import { createPrismaStub } from './support/prisma-stub';

describe('OidcPrincipalResolver', () => {
  it('resolves an active platform user from issuer and subject', async () => {
    const { prisma } = createPrismaStub();
    const resolver = new OidcPrincipalResolver(prisma);

    await prisma.platformUser.create({
      data: {
        id: 'alice', username: 'alice', loginUsername: 'alice', passwordHash: 'unused',
        oidcIssuer: 'https://issuer.example/realms/cyber-range', oidcSubject: 'alice-subject', role: 'user', status: 'active',
      },
    });

    await expect(resolver.resolve({ issuer: 'https://issuer.example/realms/cyber-range', subject: 'alice-subject' })).resolves.toEqual(
      expect.objectContaining({ id: 'alice', username: 'alice', role: 'user', status: 'active' }),
    );
  });

  it('rejects unknown or disabled OIDC identities', async () => {
    const { prisma } = createPrismaStub();
    const resolver = new OidcPrincipalResolver(prisma);

    await prisma.platformUser.create({
      data: {
        id: 'bob', username: 'bob', loginUsername: 'bob', passwordHash: 'unused',
        oidcIssuer: 'https://issuer.example/realms/cyber-range', oidcSubject: 'bob-subject', role: 'user', status: 'disabled',
      },
    });

    await expect(resolver.resolve({ issuer: 'https://issuer.example/realms/cyber-range', subject: 'missing-subject' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(resolver.resolve({ issuer: 'https://issuer.example/realms/cyber-range', subject: 'bob-subject' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('enforces platform RBAC login: allows workspace-optional learners and rejects roleless users', async () => {
    const previousMode = process.env.PLATFORM_RBAC_MODE;
    const previousAuth = process.env.PLATFORM_AUTH_MODE;
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    try {
      const issuer = 'https://issuer.example/realms/cyber-range';
      const { prisma } = createPrismaStub();
      const learnerRow = await prisma.platformUser.create({
        data: { id: 'learner', username: 'learner', loginUsername: 'learner', passwordHash: '', cloudWorkspaceId: null, isPlatformManager: false, oidcIssuer: issuer, oidcSubject: 'learner-subject', role: 'user', status: 'active' },
      });
      await prisma.platformUser.create({
        data: { id: 'nobody', username: 'nobody', loginUsername: 'nobody', passwordHash: '', cloudWorkspaceId: null, oidcIssuer: issuer, oidcSubject: 'nobody-subject', role: 'user', status: 'active' },
      });
      const identity = { resolve: jest.fn(), confirmActive: jest.fn().mockResolvedValue({ username: 'learner' }) };
      jest.spyOn(prisma.platformUser, 'findUnique')
        .mockResolvedValueOnce({ ...learnerRow, lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] } as any)
        .mockResolvedValueOnce({ lifecycleType: 'staff', status: 'active', accessBlockReasons: [], classEnrollments: [] } as any);
      jest.spyOn(prisma.identityProvisioning, 'findFirst').mockResolvedValue(null);
      jest.spyOn(prisma.userRoleAssignment, 'findMany')
        .mockResolvedValueOnce([{ role: { key: 'learner', permissions: [] }, scopeType: 'platform', scopeId: '' }] as any)
        .mockResolvedValueOnce([] as any);

      const resolver = new OidcPrincipalResolver(prisma, identity as never);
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
