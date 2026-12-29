import {
  BadRequestException,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  INestApplication,
  NotFoundException,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Prisma } from '@aliyun-cyber-range/database/generated/client';
import { accountAccessInclude } from '@aliyun-cyber-range/database/account-lifecycle';
import { canAccessMcpTool, getMcpToolCatalogEntry } from '@aliyun-cyber-range/scenario-runtime';
import fs, { readdirSync, readFileSync } from 'node:fs';
import path, { join, relative } from 'node:path';
import { lastValueFrom, of } from 'rxjs';
import request from 'supertest';
import ts from 'typescript';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { CloudWorkspacesService } from '../src/admin/cloud-workspaces.service';
import { McpManagementService } from '../src/admin/mcp-management.service';
import { OidcJwtVerifier } from '../src/admin/oidc-jwt-verifier';
import { OidcPrincipalResolver } from '../src/admin/oidc-principal-resolver';
import {
  getCurrentCloudWorkspaceId,
  getCurrentCloudWorkspaceScope,
  runInCloudWorkspace,
  runInSystemCloudWorkspaceScope,
} from '../src/auth/cloud-workspace-scope';
import { assertDelegatedApiScopes, resolveDelegatedScopes } from '../src/auth/delegated-api-scopes';
import { McpResponseInterceptor, redactMcpMetadata } from '../src/auth/mcp-response.interceptor';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { apiPermissionRule } from '../src/authorization/api-permissions';
import { AuthorizationController } from '../src/authorization/authorization.controller';
import { assertAuthorizationManagers } from '../src/authorization/authorization-invariants';
import { customizablePermissions, PRESET_ROLES } from '../src/authorization/permission-catalog';
import {
  type AccessGrant,
  assertCanRevoke,
  compareAccess,
  compatibleRoleScope,
  CORE_PLATFORM_ADMIN_PERMISSIONS,
  defaultOverrideScope,
  hasPermission,
  hasTeachingPermission,
  isPlatformAdmin,
  modulesFor,
  permissionsForTarget,
  planLegacyMigration,
} from '../src/authorization/platform-access';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { configureApp } from '../src/bootstrap/configure-app';
import { scopePrismaQuery, scopePrismaResult } from '../src/database/prisma-workspace-scope';
import {
  IdentityDirectoryTimeout,
  KeycloakAccountProvisioner,
} from '../src/identity/keycloak-account-provisioner';
import { PlatformAccountsService } from '../src/identity/platform-accounts.service';
import { auditDetails } from '../src/identity/platform-audit-view';
import { importCredentialAvailable } from '../src/teaching/import-credential-policy';
import { learnerAccountActions, teacherDisableReason } from '../src/teaching/learner-account-policy';
import { resolveLearnerInstanceTarget } from '../src/teaching/learner-instance-scope';
import { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import { startFakeKeycloakServer } from './support/fake-keycloak-http-server';
import { createPrismaStub } from './support/prisma-stub';

const ISSUER = 'https://identity.example/realms/cyber-range';
const actor = {
  id: 'u',
  username: 'user',
  role: 'user' as const,
  isPlatformManager: false,
  cloudWorkspaceId: 'A',
};
const storedGrant = (key: string, scopeId = '', permissions: string[] = []) => ({
  id: `${key}-${scopeId}`,
  userId: 'u',
  scopeType: scopeId ? 'workspace' : 'platform',
  scopeId,
  status: 'active',
  role: { key, permissions: permissions.map((permission) => ({ permission })) },
  user: { status: 'active' },
});
const accessGrant = (
  o: Partial<AccessGrant> & Pick<AccessGrant, 'roleKey' | 'scopeType' | 'scopeId'>,
): AccessGrant => ({
  id: o.id ?? `${o.roleKey}-${o.scopeId || 'platform'}`,
  userId: o.userId ?? 'user-1',
  permissions: o.permissions ?? [],
  status: o.status ?? 'active',
  userStatus: o.userStatus ?? 'active',
  ...o,
});
const roleRow = (key: string, name: string) => ({
  id: `role-${key}`,
  key,
  name,
  description: '',
  preset: true,
  revision: 1,
  permissions: [],
});
const adminReq = (id = 'admin-1'): AuthenticatedPlatformRequest => {
  const user = { id, username: 'admin', role: 'admin', isPlatformManager: true, cloudWorkspaceId: null };
  return {
    headers: {},
    requestId: 'req-1',
    adminUser: user,
    authContext: { user, source: 'web', oauthClientId: 'platform-web' },
  } as unknown as AuthenticatedPlatformRequest;
};

let delegatedScopes = ['ranges:read'];
let delegatedAzp = 'mcp-gateway';
let delegatedSideEffects = 0;

@Controller('admin/ranges')
@UseGuards(AdminAuthGuard)
class ScopedRangeFixtureController {
  @Get(':id') read() {
    return {
      id: 'range-1',
      status: 'running',
      expiresAt: new Date('2026-10-11T01:00:00Z'),
      runtimeCredentials: { username: 'root', password: 'fixture-canary-secret' },
      accessEntry: { publicIp: '203.0.113.10', ssh: 'fixture-canary-secret' },
    };
  }
  @Post(':id/destroy') destroy() {
    delegatedSideEffects++;
    return { accepted: true };
  }
}

@Controller('admin')
@UseGuards(AdminAuthGuard)
class LegacyWriteFixtureController {
  @Get('provision-jobs/:id/steps') steps() {
    delegatedSideEffects++;
    return { stdoutExcerpt: 'fixture-canary-secret' };
  }
  @Post('image-imports') upload() {
    delegatedSideEffects++;
    return { uploadUrl: 'fixture-canary-secret' };
  }
  @Post('image-imports/:id/complete') complete() {
    delegatedSideEffects++;
    return { accepted: true };
  }
  @Post('image-catalog/collect') collect() {
    delegatedSideEffects++;
    return { accepted: true };
  }
}

describe('Auth, RBAC, Guard, OIDC Principal, Delegated Scopes, Controller Contract & Workspace Scope', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('enforces RBAC modes (off/shadow/enforce), workspace-scoped grants, ex-teacher revocation, and guard routing', async () => {
    for (const mode of ['off', 'shadow'] as const) {
      process.env.PLATFORM_RBAC_MODE = mode;
      const prisma = {
        userRoleAssignment: { findMany: jest.fn().mockResolvedValue([storedGrant('platform_admin')]) },
      };
      const access = new PlatformAccessService(prisma as never);
      expect((await access.allows(actor, 'iam.role.assign', { type: 'platform' })).ok).toBe(false);
      expect(await access.platformAdmin(actor)).toBe(false);
      expect(await access.summarize('u')).toEqual({ rbacMode: mode });
      if (mode === 'off') expect(prisma.userRoleAssignment.findMany).not.toHaveBeenCalled();
      else
        expect(prisma.userRoleAssignment.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { userId: 'u' } }),
        );
    }

    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'legacy';
    const findGrants = jest
      .fn()
      .mockResolvedValue([
        storedGrant('range_author', 'A'),
        storedGrant('custom-observer', 'B', ['module.range.access', 'range.template.read']),
      ]);
    const access = new PlatformAccessService({ userRoleAssignment: { findMany: findGrants } } as never);
    const guard = new AdminAuthGuard(
      {
        verifyAccessToken: async () => ({ issuer: 'issuer', subject: 'subject', authorizedParty: 'web' }),
      } as never,
      { resolve: async () => actor } as never,
      { resolve: async (_: unknown, id: string) => ({ cloudWorkspaceId: id, isReadOnly: false }) } as never,
      access,
    );
    const call = (p: string, method: string, ws: string) =>
      guard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            method,
            originalUrl: p,
            headers: { authorization: 'Bearer h.p.s', 'x-cloud-workspace-id': ws },
          }),
        }),
      } as never);
    await expect(call('/admin/scenarios', 'GET', 'B')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call('/admin/scenarios', 'GET', 'A')).resolves.toBe(true);
    await expect(call('/admin/instances/launch', 'POST', 'A')).resolves.toBe(true);
    await expect(call('/admin/instances/launch', 'POST', 'B')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call('/admin/instances/id/access', 'GET', 'B')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call('/admin/scenarios', 'GET', 'C')).rejects.toBeInstanceOf(ForbiddenException);
    findGrants.mockResolvedValue([
      storedGrant('custom-observer', 'B', ['module.range.access', 'range.template.read']),
    ]);
    await expect(call('/admin/instances/launch', 'POST', 'A')).rejects.toBeInstanceOf(ForbiddenException);

    const memberships = jest.fn().mockResolvedValue([{ cloudWorkspaceId: 'A' }]);
    const spaces = new CloudWorkspacesService({
      userRoleAssignment: { findMany: async () => [storedGrant('range_author', 'B')], count: async () => 0 },
      workspaceMembership: { findMany: memberships },
      platformUser: {
        findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A', selectedCloudWorkspaceId: 'B' }),
      },
      cloudWorkspace: {
        findUnique: async ({ where }: any) => ({ id: where.id, provider: 'alibaba_cloud', archivedAt: null }),
      },
    } as never);
    await expect(spaces.resolve(actor, 'B')).rejects.toBeInstanceOf(ForbiddenException);
    expect((await spaces.resolve(actor)).cloudWorkspaceId).toBe('A');
    expect(memberships).not.toHaveBeenCalled();

    process.env.OIDC_ISSUER = 'http://fixture.invalid';
    const exPrisma = {
      userRoleAssignment: { findMany: async () => [storedGrant('learner')] },
      teachingClass: { findUnique: jest.fn(), update: jest.fn() },
      cloudWorkspace: {
        findUnique: async () => ({ id: 'A', archivedAt: null, isReadOnly: false, accountUid: 'fixture' }),
      },
      platformUser: {
        findUnique: async () => ({
          status: 'active',
          cloudWorkspaceId: 'A',
          lifecycleType: 'staff',
          accessBlockReasons: [],
          classEnrollments: [],
          oidcIssuer: 'http://fixture.invalid',
          oidcSubject: 'subject',
        }),
      },
      identityProvisioning: { findFirst: async () => null },
      workspaceMembership: { findUnique: async () => null },
      $executeRaw: jest.fn(),
      $transaction: async (w: any) => w(exPrisma),
    };
    const classes = new TeachingClassService(exPrisma as never, new PlatformAccessService(exPrisma as never));
    await expect(classes.list(actor, 'A')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(classes.learners(actor, 'A')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(classes.rename(actor, 'class', 'changed', 'A')).rejects.toThrow('班级不存在');
    expect(exPrisma.teachingClass.update).not.toHaveBeenCalled();

    expect(
      apiPermissionRule('PATCH', '/admin/platform-images/image', { visibility: 'platform' })?.all,
    ).toContain('range.image.publish');
    expect(apiPermissionRule('POST', '/admin/instances/id/actions/open-vnc')?.all).toContain(
      'range.credentials.read',
    );
    expect(apiPermissionRule('POST', '/admin/future-sensitive-api')).toBeNull();

    const scopedAccess = new PlatformAccessService({
      userRoleAssignment: {
        findMany: async () => [
          storedGrant('range_author', 'A'),
          storedGrant('custom-observer', 'B', ['module.range.access', 'range.image.read']),
          { ...storedGrant('platform_admin'), status: 'pending' },
        ],
      },
      platformUser: { findUnique: async () => ({ status: 'active', cloudWorkspaceId: 'A' }) },
      workspaceMembership: { findUnique: async () => ({ cloudWorkspaceId: 'A' }) },
      teachingClass: { findMany: async () => [] },
    } as never);
    expect(await scopedAccess.summarize('u')).toMatchObject({
      rbacMode: 'enforce',
      permissions: [],
      permissionGrants: [expect.anything()],
    });
    const grants = await scopedAccess.grants('u');
    expect([
      hasPermission(grants, 'u', 'range.instance.create', { type: 'workspace', id: 'A' }),
      hasPermission(grants, 'u', 'range.instance.create', { type: 'workspace', id: 'B' }),
    ]).toEqual([true, false]);

    process.env.PLATFORM_RBAC_MODE = 'shadow';
    const shadowAccess = new PlatformAccessService({
      userRoleAssignment: {
        findMany: async () => {
          throw new Error('db down');
        },
      },
    } as never);
    const admin = { ...actor, role: 'admin' as const, isPlatformManager: true };
    expect([
      (await shadowAccess.allows(admin, 'platform.settings.manage', { type: 'platform' })).ok,
      (await shadowAccess.allows(actor, 'iam.role.assign', { type: 'platform' })).ok,
    ]).toEqual([true, false]);
    const sGuard = new AdminAuthGuard(
      {
        verifyAccessToken: async () => ({ issuer: 'issuer', subject: 'user', authorizedParty: 'web' }),
      } as never,
      { resolve: async () => actor } as never,
      undefined,
      shadowAccess,
    );
    const sCall = (p: string, method = 'GET') =>
      sGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({ method, originalUrl: p, headers: { authorization: 'Bearer a.b.c' } }),
        }),
      } as never);
    await expect(sCall('/admin/scenarios')).resolves.toBe(true);
    await expect(sCall('/admin/system-config')).rejects.toThrow('Admin access required');
    await expect(sCall('/admin/authorization/assignments', 'POST')).rejects.toThrow('平台授权尚未启用');

    const bareGuard = new AdminAuthGuard({} as never, {} as never);
    const allowsUser = (p: string, m: string) => (bareGuard as any).isAuthenticatedUserRoute(p, m);
    expect(allowsUser('/admin/system-config/instance-type-availability', 'GET')).toBe(true);
    for (const p of [
      '/admin/image-catalog/public',
      '/admin/image-catalog/custom',
      '/admin/image-catalog/mogong',
    ])
      expect(allowsUser(p, 'GET')).toBe(false);
    await expect(
      bareGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: 'Bearer legacy-session-token' },
            originalUrl: '/admin/scenarios',
            method: 'GET',
          }),
        }),
      } as never),
    ).rejects.toThrow('Missing or invalid admin token');

    const reqObj: Record<string, unknown> = {
      headers: { authorization: 'Bearer header.payload.signature' },
      originalUrl: '/admin/scenarios',
      method: 'GET',
    };
    const okGuard = new AdminAuthGuard(
      {
        verifyAccessToken: jest
          .fn()
          .mockResolvedValue({
            issuer: 'https://issuer.example/realms/cyber-range',
            subject: 'alice-subject',
            audience: ['platform-api'],
          }),
      } as never,
      {
        resolve: jest
          .fn()
          .mockResolvedValue({
            id: 'alice',
            username: 'alice',
            role: 'user',
            status: 'active',
            cloudWorkspaceId: 'oidc-fixture-space',
            isPlatformManager: false,
            selectedCloudWorkspaceId: null,
          }),
      } as never,
    );
    await expect(
      okGuard.canActivate({ switchToHttp: () => ({ getRequest: () => reqObj }) } as never),
    ).resolves.toBe(true);
    expect(reqObj.adminUser).toEqual({
      id: 'alice',
      username: 'alice',
      role: 'user',
      cloudWorkspaceId: 'oidc-fixture-space',
      isPlatformManager: false,
      selectedCloudWorkspaceId: null,
    });
  });

  it('resolves active OIDC principals, rejects unknown/disabled/roleless users, and permits workspace-optional learners', async () => {
    const { prisma } = createPrismaStub();
    await prisma.platformUser.create({
      data: {
        id: 'alice',
        username: 'alice',
        loginUsername: 'alice',
        passwordHash: 'u',
        oidcIssuer: ISSUER,
        oidcSubject: 'alice-subject',
        role: 'user',
        status: 'active',
      },
    });
    await prisma.platformUser.create({
      data: {
        id: 'bob',
        username: 'bob',
        loginUsername: 'bob',
        passwordHash: 'u',
        oidcIssuer: ISSUER,
        oidcSubject: 'bob-subject',
        role: 'user',
        status: 'disabled',
      },
    });
    const resolver = new OidcPrincipalResolver(prisma);
    await expect(resolver.resolve({ issuer: ISSUER, subject: 'alice-subject' })).resolves.toMatchObject({
      id: 'alice',
      username: 'alice',
      role: 'user',
      status: 'active',
    });
    await expect(resolver.resolve({ issuer: ISSUER, subject: 'missing-subject' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(resolver.resolve({ issuer: ISSUER, subject: 'bob-subject' })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.PLATFORM_AUTH_MODE = 'keycloak';
    const learner = await prisma.platformUser.create({
      data: {
        id: 'learner',
        username: 'learner',
        loginUsername: 'learner',
        passwordHash: '',
        cloudWorkspaceId: null,
        isPlatformManager: false,
        oidcIssuer: ISSUER,
        oidcSubject: 'learner-subject',
        role: 'user',
        status: 'active',
      },
    });
    await prisma.platformUser.create({
      data: {
        id: 'nobody',
        username: 'nobody',
        loginUsername: 'nobody',
        passwordHash: '',
        cloudWorkspaceId: null,
        oidcIssuer: ISSUER,
        oidcSubject: 'nobody-subject',
        role: 'user',
        status: 'active',
      },
    });
    const identity = {
      resolve: jest.fn(),
      confirmActive: jest.fn().mockResolvedValue({ username: 'learner' }),
    };
    jest
      .spyOn(prisma.platformUser, 'findUnique')
      .mockResolvedValueOnce({
        ...learner,
        lifecycleType: 'staff',
        status: 'active',
        accessBlockReasons: [],
        classEnrollments: [],
      } as any)
      .mockResolvedValueOnce({
        lifecycleType: 'staff',
        status: 'active',
        accessBlockReasons: [],
        classEnrollments: [],
      } as any);
    jest.spyOn(prisma.identityProvisioning, 'findFirst').mockResolvedValue(null);
    jest
      .spyOn(prisma.userRoleAssignment, 'findMany')
      .mockResolvedValueOnce([
        { role: { key: 'learner', permissions: [] }, scopeType: 'platform', scopeId: '' },
      ] as any)
      .mockResolvedValueOnce([] as any);

    const kcResolver = new OidcPrincipalResolver(prisma, identity as never);
    await expect(kcResolver.resolve({ issuer: ISSUER, subject: 'learner-subject' })).resolves.toMatchObject({
      id: 'learner',
      role: 'user',
      isPlatformManager: false,
      workspaceOptional: true,
    });
    expect(identity.resolve).not.toHaveBeenCalled();
    await expect(kcResolver.resolve({ issuer: ISSUER, subject: 'nobody-subject' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('enforces delegated API scopes, MCP metadata redaction, and verified HTTP boundary isolation', async () => {
    const check = (m: string, p: string, s: string[]) =>
      assertDelegatedApiScopes(m, p, resolveDelegatedScopes('admin', s));
    for (const [m, p, s] of [
      ['POST', '/admin/ranges/r1/destroy', ['ranges:read']],
      ['POST', '/admin/billing/sync', ['billing:read']],
      ['DELETE', '/admin/platform-image-tags/tag-1', ['images:read']],
      ['POST', '/admin/cloud-workspaces/ws1/switch', ['settings:read']],
      ['GET', '/admin/cloud-workspaces', ['ranges:create']],
      ['POST', '/admin/instances/s1/actions/pack-image', ['instances:control']],
      ['POST', '/admin/ranges/r1/nodes/n1/actions/pack-image', ['ranges:control']],
      ['GET', '/admin/instances/s1/access', ['instances:read']],
      ['POST', '/admin/ranges/r1/nodes/n1/actions/open-vnc', ['ranges:read']],
      ['GET', '/admin/provision-jobs/j1/steps', ['jobs:read']],
      ['POST', '/admin/image-imports', ['images:write']],
      ['POST', '/admin/image-imports/import1/complete', ['images:write']],
      ['POST', '/admin/image-catalog/collect', ['images:write']],
      ['POST', '/admin/ranges', ['ranges:create']],
      ['POST', '/admin/ranges/r1/create', ['ranges:create']],
      ['POST', '/admin/ranges/r1/actions/anything', ['ranges:control']],
      ['GET', '/admin/scenarios-unsafe', ['templates:read']],
      ['GET', '/admin/ranges/r1/access', ['ranges:write']],
    ] as Array<[string, string, string[]]>)
      expect(() => check(m, p, s)).toThrow('Delegated token lacks permission');

    for (const [m, p, s] of [
      ['GET', '/admin/provision-jobs/j1', ['jobs:read']],
      ['POST', '/admin/image-imports/import1/retry', ['images:write']],
      ['DELETE', '/admin/platform-image-tags/tag-1', ['images:write']],
      ['GET', '/admin/instances/s1/access', ['instances:read', 'instances:credentials:read']],
      ['POST', '/admin/instances/s1/actions/pack-image', ['instances:control', 'images:write']],
      ['GET', '/admin/cloud-workspaces/current', ['ranges:create']],
      ['GET', '/admin/cloud-workspaces', ['settings:read']],
      ['GET', '/admin/scenarios/t1', ['templates:write']],
      ['GET', '/admin/ranges/r1', ['ranges:write']],
    ] as Array<[string, string, string[]]>)
      expect(() => check(m, p, s)).not.toThrow();

    expect([
      resolveDelegatedScopes('admin', ['openid', 'ranges:unknown']).size,
      resolveDelegatedScopes('user', ['billing:sync']).size,
      resolveDelegatedScopes('admin', ['some-unknown-scope']).size,
      resolveDelegatedScopes('user', ['openid', 'profile']).has('ranges:create'),
    ]).toEqual([0, 0, 0, true]);
    for (const p of [
      '/admin/billing/oss-binding',
      '/admin/billing/oss-binding/create',
      '/admin/billing/oss-binding/ledger-owned/end',
    ]) {
      expect(() => check('POST', p, ['billing:sync'])).toThrow();
      expect(() => check('POST', p, ['settings:write'])).toThrow();
      expect(() => check('POST', p, ['billing:sync', 'settings:write'])).not.toThrow();
    }
    expect(() => check('GET', '/admin/billing/oss-binding', ['billing:read'])).not.toThrow();
    expect(() => check('GET', '/admin/billing/oss-binding', ['settings:write'])).toThrow();
    expect(() => check('POST', '/admin/instances/networks/ensure', ['settings:write'])).toThrow();
    expect(() => check('POST', '/admin/instances/networks/ensure', ['instances:create'])).toThrow();
    expect(() =>
      check('POST', '/admin/instances/networks/ensure', ['settings:write', 'instances:create']),
    ).not.toThrow();

    const sample = {
      id: 's1',
      status: 'running',
      runtimeCredentials: { password: 'guest-secret' },
      accessEntry: { publicIp: '203.0.113.10', ssh: 'guest-secret', vnc_url: 'ticket-secret' },
      graph: { nodes: [{ id: 'n1', customPassword: 'secret', label: 'host' }] },
      previewToken: 'opaque-preview',
      createdAt: new Date('2026-10-11T00:00:00Z'),
    };
    expect(redactMcpMetadata(sample)).toEqual({
      id: 's1',
      status: 'running',
      accessEntry: { publicIp: '203.0.113.10' },
      graph: { nodes: [{ id: 'n1', label: 'host' }] },
      previewToken: 'opaque-preview',
      createdAt: '2026-10-11T00:00:00.000Z',
    });
    const read = (source: string, method: string, p: string) =>
      lastValueFrom(
        new McpResponseInterceptor().intercept(
          {
            switchToHttp: () => ({ getRequest: () => ({ authContext: { source }, method, originalUrl: p }) }),
          } as never,
          { handle: () => of(sample) },
        ),
      );
    expect(JSON.stringify(await read('mcp', 'GET', '/admin/instances/s1'))).not.toContain('guest-secret');
    expect([
      await read('mcp', 'GET', '/admin/instances/s1/access'),
      await read('mcp', 'POST', '/admin/ranges/r1/nodes/n1/actions/open-vnc'),
      await read('web', 'GET', '/admin/instances/s1'),
    ]).toEqual([sample, sample, sample]);

    const mod = await Test.createTestingModule({
      controllers: [ScopedRangeFixtureController, LegacyWriteFixtureController],
      providers: [
        AdminAuthGuard,
        {
          provide: OidcJwtVerifier,
          useValue: {
            verifyAccessToken: async () => ({
              issuer: 'https://fixture-issuer',
              subject: 'sub-1',
              audience: ['platform-api'],
              authorizedParty: delegatedAzp,
              scopes: delegatedScopes,
            }),
          },
        },
        {
          provide: OidcPrincipalResolver,
          useValue: {
            resolve: async () => ({
              id: 'user-1',
              username: 'fixture',
              role: 'admin',
              isPlatformManager: true,
            }),
          },
        },
      ],
    }).compile();
    const app: INestApplication = mod.createNestApplication();
    configureApp(app);
    app.useGlobalInterceptors(new McpResponseInterceptor());
    await app.init();
    try {
      for (const azp of ['mcp-gateway', 'platform-web']) {
        delegatedScopes = ['ranges:read'];
        delegatedAzp = azp;
        delegatedSideEffects = 0;
        await request(app.getHttpServer())
          .post('/admin/ranges/range-1/destroy')
          .set('Authorization', 'Bearer a.b.c')
          .send({})
          .expect(403);
        expect(delegatedSideEffects).toBe(0);
        const r = await request(app.getHttpServer())
          .get('/admin/ranges/range-1')
          .set('Authorization', 'Bearer a.b.c')
          .expect(200);
        expect(JSON.stringify(r.body)).not.toContain('fixture-canary-secret');
        expect(r.body.expiresAt).toBe('2026-10-11T01:00:00.000Z');
      }
      delegatedScopes = ['ranges:destroy'];
      delegatedAzp = 'mcp-gateway';
      delegatedSideEffects = 0;
      await request(app.getHttpServer())
        .post('/admin/ranges/range-1/destroy')
        .set('Authorization', 'Bearer a.b.c')
        .send({})
        .expect(201);
      expect(delegatedSideEffects).toBe(1);
      delegatedScopes = ['jobs:read'];
      delegatedSideEffects = 0;
      expect(
        JSON.stringify(
          (
            await request(app.getHttpServer())
              .get('/admin/provision-jobs/j1/steps')
              .set('Authorization', 'Bearer a.b.c')
              .expect(403)
          ).body,
        ),
      ).not.toContain('fixture-canary-secret');
      delegatedScopes = ['images:write'];
      for (const p of [
        '/admin/image-imports',
        '/admin/image-imports/i1/complete',
        '/admin/image-catalog/collect',
      ])
        await request(app.getHttpServer()).post(p).set('Authorization', 'Bearer a.b.c').send({}).expect(403);
      await request(app.getHttpServer())
        .post('/admin/ranges/range-1/destroy')
        .set('Authorization', 'Bearer a.b.c extra')
        .send({})
        .expect(401);
      expect(delegatedSideEffects).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('requires AdminAuthGuard on all non-public controllers and enforces Prisma cloud-workspace query scoping', async () => {
    const publicControllers = new Set([
      'app.controller.ts',
      'identity/learner-auth.controller.ts',
      'container-runtime/container-host-bootstrap.controller.ts',
    ]);
    const routeDecorators = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'All', 'Head', 'Options']);
    const decs = (n: ts.ClassDeclaration | ts.MethodDeclaration) =>
      (ts.getDecorators(n) ?? []).flatMap((d) => (ts.isCallExpression(d.expression) ? [d.expression] : []));
    const hasGuard = (c: readonly ts.CallExpression[]) =>
      c.some(
        (x) =>
          ts.isIdentifier(x.expression) &&
          x.expression.text === 'UseGuards' &&
          x.arguments.some((a) => ts.isIdentifier(a) && a.text === 'AdminAuthGuard'),
      );
    const unguarded = (src: string) => {
      const sf = ts.createSourceFile('controller.ts', src, ts.ScriptTarget.Latest, true);
      const miss: string[] = [];
      for (const st of sf.statements) {
        if (!ts.isClassDeclaration(st)) continue;
        const cs = decs(st);
        if (
          !cs.some((c) => ts.isIdentifier(c.expression) && c.expression.text === 'Controller') ||
          hasGuard(cs)
        )
          continue;
        for (const m of st.members) {
          if (!ts.isMethodDeclaration(m)) continue;
          const ms = decs(m);
          if (
            ms.some((c) => ts.isIdentifier(c.expression) && routeDecorators.has(c.expression.text)) &&
            !hasGuard(ms)
          )
            miss.push(`${st.name?.text}.${m.name.getText(sf)}`);
        }
      }
      return miss;
    };
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = join(dir, e.name);
        return e.isDirectory() ? walk(p) : e.name.endsWith('.controller.ts') ? [p] : [];
      });
    const srcRoot = join(__dirname, '../src');
    for (const p of walk(srcRoot)) {
      const rel = relative(srcRoot, p).replaceAll('\\', '/');
      if (!publicControllers.has(rel))
        expect({ rel, missing: unguarded(readFileSync(p, 'utf8')) }).toEqual({ rel, missing: [] });
    }
    expect(
      unguarded(
        `@Controller('admin/f') export class F { @Get('g') @UseGuards(AdminAuthGuard) g() {} @Post('u') // @UseGuards(AdminAuthGuard)\n u() {} }`,
      ),
    ).toEqual(['F.u']);
    expect(
      unguarded(
        `@UseGuards(AdminAuthGuard) @Controller('admin/c') class C { @Get() r() {} } @Controller('admin/m') class M { @UseGuards(AdminAuthGuard) @Options() r() {} }`,
      ),
    ).toEqual([]);

    const scope = {
      cloudWorkspaceId: 'workspace-a',
      provider: 'alibaba_cloud' as const,
      accountUid: '100001',
    };
    expect(
      await Promise.all(
        ['a', 'b'].map((id) =>
          runInCloudWorkspace({ ...scope, cloudWorkspaceId: id }, async () => {
            await new Promise((r) => setTimeout(r, id === 'a' ? 15 : 2));
            return getCurrentCloudWorkspaceId();
          }),
        ),
      ),
    ).toEqual(['a', 'b']);
    expect(getCurrentCloudWorkspaceScope()).toBeNull();
    runInCloudWorkspace(scope, () => {
      runInSystemCloudWorkspaceScope(() => expect(getCurrentCloudWorkspaceScope()).toEqual({ system: true }));
      expect(getCurrentCloudWorkspaceId()).toBe('workspace-a');
    });

    expect(
      scopePrismaQuery(
        'RangeInstance',
        'findUnique',
        { where: { id: 'i-b', cloudWorkspaceId: 'workspace-b', OR: [{ cloudWorkspaceId: 'workspace-b' }] } },
        scope,
      ).where,
    ).toEqual({ id: 'i-b', cloudWorkspaceId: 'workspace-a', OR: [{ cloudWorkspaceId: 'workspace-b' }] });
    expect(
      scopePrismaQuery(
        'PlatformImageTag',
        'upsert',
        {
          where: { normalizedName: 'linux' },
          create: { name: 'Linux', normalizedName: 'linux' },
          update: {},
        },
        scope,
      ).where,
    ).toEqual({
      cloudWorkspaceId: 'workspace-a',
      cloudWorkspaceId_normalizedName: { cloudWorkspaceId: 'workspace-a', normalizedName: 'linux' },
    });
    for (const model of ['BillingLineItem', 'BillingAnomaly'])
      expect(
        scopePrismaQuery(
          model,
          'findUnique',
          {
            where: {
              cloudProvider_sourceFingerprint: { cloudProvider: 'alibaba_cloud', sourceFingerprint: 'fp' },
            },
          },
          scope,
        ).where,
      ).toEqual({
        cloudWorkspaceId: 'workspace-a',
        cloudWorkspaceId_cloudProvider_sourceFingerprint: {
          cloudWorkspaceId: 'workspace-a',
          cloudProvider: 'alibaba_cloud',
          sourceFingerprint: 'fp',
        },
      });
    expect(
      scopePrismaQuery('RangeInstance', 'createMany', { data: [{ name: 'one' }, { name: 'two' }] }, scope)
        .data,
    ).toEqual([
      { name: 'one', cloudWorkspaceId: 'workspace-a' },
      { name: 'two', cloudWorkspaceId: 'workspace-a' },
    ]);
    expect(() =>
      scopePrismaQuery(
        'RangeInstance',
        'update',
        { where: { id: 'one' }, data: { cloudWorkspaceId: 'workspace-b' } },
        scope,
      ),
    ).toThrow('cannot move');
    expect(() =>
      scopePrismaQuery(
        'PlatformImageAsset',
        'create',
        { data: { provider: 'tencent_cloud', accountUid: scope.accountUid } },
        scope,
      ),
    ).toThrow('provider does not match');
    expect(() =>
      scopePrismaQuery('BillingLedgerResource', 'create', { data: { cloudAccountUid: '100002' } }, scope),
    ).toThrow('account does not match');

    const sel = { include: { ownerUser: { select: { username: true } } } };
    expect(
      scopePrismaResult(
        'ImageImportJob',
        { ownerUser: { username: 'secret', cloudWorkspaceId: 'other' } },
        sel,
        scope,
      ),
    ).toEqual({ ownerUser: null });
    expect(
      scopePrismaResult(
        'ImageImportJob',
        { ownerUser: { username: 'alice', cloudWorkspaceId: 'workspace-a' } },
        sel,
        scope,
      ),
    ).toEqual({ ownerUser: { username: 'alice' } });

    const ro = { ...scope, isReadOnly: true };
    expect(() => scopePrismaQuery('RangeTemplate', 'create', { data: { name: 'new' } }, ro)).toThrow(
      'read-only',
    );
    expect(
      scopePrismaQuery('OperationAuditEvent', 'create', { data: { phase: 'requested' } }, ro).data
        .cloudWorkspaceId,
    ).toBe('workspace-a');
    expect(() =>
      scopePrismaQuery(
        'CloudImageImportBucket',
        'update',
        { where: { id: 'b' }, data: { regionId: 'ap-other' } },
        scope,
      ),
    ).toThrow('immutable');
    expect(
      scopePrismaQuery(
        'ImageImportJob',
        'create',
        { data: { managedBucket: { connect: { id: 'f' } } } },
        scope,
      ).data.managedBucket.connect,
    ).toEqual({ id: 'f', cloudWorkspaceId: 'workspace-a' });
    const tokQ = {
      where: { jtiHash: 'abc' },
      create: { jtiHash: 'abc', tokenKind: 'host_bootstrap', expiresAt: new Date() },
      update: { consumedAt: new Date() },
    };
    expect(scopePrismaQuery('ContainerRuntimeToken', 'upsert', tokQ, scope)).toEqual(tokQ);
    expect(
      scopePrismaQuery('ContainerRuntimeToken', 'findUnique', { where: { jtiHash: 'abc' } }, null),
    ).toEqual({ where: { jtiHash: 'abc' } });
  });
});

describe('Platform access overrides, multi-class learner isolation & directory HTTP contracts', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, {
      PLATFORM_RBAC_MODE: 'enforce',
      OIDC_ISSUER: ISSUER,
      KEYCLOAK_PROVISIONER_CLIENT_ID: 'provisioner',
      KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'secret',
      OIDC_TOKEN_ENDPOINT: 'https://identity.example/token',
      KEYCLOAK_ADMIN_BASE_URL: 'https://identity.example',
      KEYCLOAK_REALM: 'cyber-range',
    });
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('enforces permission algebra, overrides, teaching/billing scopes, last-admin protection & legacy migration', async () => {
    const g = (extra: Partial<AccessGrant>): AccessGrant =>
      accessGrant({
        id: 'a1',
        userId: 'u1',
        roleKey: 'range_author',
        scopeType: 'workspace',
        scopeId: 'ws-1',
        ...extra,
      });
    const grants: AccessGrant[] = [
      g({ id: 'assign-1' }),
      g({
        id: 'override:g1',
        roleKey: '__user_override_grant__',
        permissions: ['range.instance.read_all'],
        overrideEffect: 'grant',
      }),
      g({
        id: 'override:d1',
        roleKey: '__user_override_deny__',
        permissions: ['range.instance.destroy'],
        scopeType: 'platform',
        scopeId: '',
        overrideEffect: 'deny',
      }),
    ];
    const ws = { type: 'workspace', id: 'ws-1' } as const;
    expect([
      hasPermission(grants, 'u1', 'range.image.read', ws),
      hasPermission(grants, 'u1', 'range.instance.read_all', ws),
      hasPermission(grants, 'u1', 'range.instance.destroy', ws),
    ]).toEqual([true, true, false]);
    expect([
      permissionsForTarget(grants, 'u1', ws).has('range.instance.read_all'),
      permissionsForTarget(grants, 'u1', ws).has('range.instance.destroy'),
    ]).toEqual([true, false]);
    expect(modulesFor(grants, 'u1')).toEqual(['workbench', 'range']);
    expect(
      modulesFor(
        [
          ...grants,
          g({
            id: 'override:d2',
            roleKey: '__user_override_deny__',
            permissions: ['module.range.access'],
            scopeType: 'platform',
            scopeId: '',
            overrideEffect: 'deny',
          }),
        ],
        'u1',
      ),
    ).toEqual(['workbench']);
    expect(
      isPlatformAdmin(
        [
          g({
            id: 'a-admin',
            userId: 'admin-2',
            roleKey: 'platform_admin',
            scopeType: 'platform',
            scopeId: '',
          }),
          g({
            id: 'override:d-admin',
            userId: 'admin-2',
            roleKey: '__user_override_deny__',
            permissions: ['iam.role.assign'],
            scopeType: 'platform',
            scopeId: '',
            overrideEffect: 'deny',
          }),
        ],
        'admin-2',
        false,
        'enforce',
      ),
    ).toBe(false);
    expect([
      defaultOverrideScope('range.image.read', 'ws-1'),
      defaultOverrideScope('platform.mcp.manage', 'ws-1'),
    ]).toEqual([
      { scopeType: 'workspace', scopeId: 'ws-1' },
      { scopeType: 'platform', scopeId: '' },
    ]);

    expect([
      hasPermission(
        [accessGrant({ roleKey: 'range_author', scopeType: 'workspace', scopeId: 'space-a' })],
        'user-1',
        'module.range.access',
        { type: 'workspace', id: 'space-a' },
      ),
      hasPermission(
        [accessGrant({ roleKey: 'range_author', scopeType: 'workspace', scopeId: 'space-a' })],
        'user-1',
        'module.range.access',
        { type: 'workspace', id: 'space-b' },
      ),
    ]).toEqual([true, false]);
    expect(PRESET_ROLES.teacher.permissions).not.toEqual(
      expect.arrayContaining(['module.range.access', 'iam.role.assign']),
    );
    expect(
      customizablePermissions(['iam.role.assign', 'platform.settings.manage', 'teaching.class.read']),
    ).toEqual(['teaching.class.read']);

    const tGrants = [
      accessGrant({ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'space-a' }),
      accessGrant({
        roleKey: 'custom-reader',
        permissions: ['teaching.class.read'],
        scopeType: 'workspace',
        scopeId: 'space-b',
      }),
    ];
    expect([
      compatibleRoleScope('teacher', true, [], 'workspace', 'space-a'),
      hasTeachingPermission(tGrants, 'user-1', 'teaching.class.manage', 'space-a', 'c1'),
      hasTeachingPermission(tGrants, 'user-1', 'teaching.class.manage', 'space-b', 'c2'),
      hasTeachingPermission(tGrants, 'user-1', 'teaching.class.read', 'space-b', 'c2'),
      hasPermission(tGrants, 'user-1', 'range.instance.create', { type: 'workspace', id: 'space-a' }),
    ]).toEqual([true, true, false, true, false]);

    const wsA = { type: 'workspace', id: 'space-a' } as const;
    const fee = accessGrant({
      roleKey: 'fee-reader',
      scopeType: 'workspace',
      scopeId: 'space-a',
      permissions: ['teaching.billing.read'],
    });
    expect([
      hasPermission([fee], fee.userId, 'teaching.billing.read', wsA),
      hasPermission([fee], fee.userId, 'teaching.billing.read', { ...wsA, id: 'space-b' }),
      hasPermission(
        [{ ...fee, scopeType: 'platform', scopeId: '' }],
        fee.userId,
        'teaching.billing.read',
        wsA,
      ),
      hasPermission([{ ...fee, scopeType: 'class' }], fee.userId, 'teaching.billing.read', wsA),
      hasPermission([{ ...fee, status: 'revoked' }], fee.userId, 'teaching.billing.read', wsA),
      hasPermission(
        [{ ...fee, roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }],
        fee.userId,
        'teaching.billing.read',
        wsA,
      ),
    ]).toEqual([true, false, false, false, false, true]);
    expect([
      modulesFor([fee], fee.userId),
      modulesFor([fee], fee.userId, 'space-a'),
      modulesFor([fee], fee.userId, 'space-b'),
    ]).toEqual([[], ['teaching'], []]);
    expect([
      compatibleRoleScope('fee', false, ['teaching.billing.read'], 'workspace', 'space-a'),
      compatibleRoleScope('fee', false, ['teaching.billing.read'], 'class', 'c1'),
      compatibleRoleScope(
        'op',
        false,
        ['teaching.billing.read', 'range.instance.read_all'],
        'workspace',
        'space-a',
      ),
      compatibleRoleScope(
        'op',
        false,
        ['teaching.billing.read', 'range.instance.read_all', 'teaching.class.read'],
        'workspace',
        'space-a',
      ),
    ]).toEqual([true, false, true, false]);
    for (const r of [
      PRESET_ROLES.teacher,
      PRESET_ROLES.teaching_admin,
      PRESET_ROLES.range_author,
      PRESET_ROLES.learner,
    ])
      expect(r.permissions).not.toContain('teaching.billing.read');

    const only = accessGrant({
      id: 'only',
      userId: 'admin',
      roleKey: 'platform_admin',
      scopeType: 'platform',
      scopeId: '',
    });
    expect(assertCanRevoke([only], 'only')).toEqual({ ok: false, code: 'last_platform_admin' });
    expect(
      assertCanRevoke(
        [
          only,
          accessGrant({
            id: 'old',
            userId: 'o',
            roleKey: 'platform_admin',
            scopeType: 'platform',
            scopeId: '',
            status: 'revoked',
          }),
        ],
        'only',
      ).ok,
    ).toBe(false);
    expect(
      assertCanRevoke(
        [
          only,
          accessGrant({
            id: 's2',
            userId: 'o',
            roleKey: 'platform_admin',
            scopeType: 'platform',
            scopeId: '',
          }),
        ],
        'only',
      ).ok,
    ).toBe(true);

    const candidates: any[] = [
      {
        id: 'mixed',
        lifecycleType: 'class_managed',
        status: 'active',
        oidcIssuer: ISSUER,
        oidcSubject: 'sub',
        accessBlockReasons: [],
        cloudWorkspaceId: 'space-a',
        classEnrollments: [
          {
            normalizedUsername: 'mixed',
            class: {
              expiresAt: new Date(Date.now() + 60_000),
              cloudWorkspaceId: 'space-a',
              cloudWorkspace: { accountUid: 'acc' },
            },
          },
        ],
      },
    ];
    const tx = {
      platformUser: {
        findMany: jest.fn(async ({ where }: { where: Prisma.PlatformUserWhereInput }) =>
          candidates.filter((u) => !where.lifecycleType || where.lifecycleType === u.lifecycleType),
        ),
      },
      identityProvisioning: { findMany: async () => [] },
      teachingClass: { findMany: async () => [] },
    } as unknown as Prisma.TransactionClient;
    await expect(assertAuthorizationManagers(tx, true, [])).rejects.toThrow(
      '必须保留至少一位有效的平台管理员',
    );
    candidates.push({ ...candidates[0], id: 'staff', lifecycleType: 'staff', classEnrollments: [] });
    await expect(assertAuthorizationManagers(tx, true, [])).resolves.toEqual([]);

    expect(
      planLegacyMigration({
        id: 'a',
        status: 'active',
        dbRole: 'user',
        dbWorkspaceId: 'space-a',
        isPlatformManager: false,
        keycloak: { role: 'admin', workspaceIds: [] },
      }),
    ).toMatchObject({
      assignments: [{ roleKey: 'platform_admin', scopeType: 'platform', scopeId: '' }],
      memberships: [{ cloudWorkspaceId: 'space-a' }],
    });
    expect(
      planLegacyMigration({
        id: 'm',
        status: 'active',
        dbRole: 'user',
        dbWorkspaceId: 'space-a',
        isPlatformManager: false,
        keycloak: { role: 'user', workspaceIds: ['space-b'] },
      }),
    ).toMatchObject({ assignments: [], reports: [{ code: 'workspace_mismatch' }] });
    expect(
      planLegacyMigration({
        id: 'd',
        status: 'disabled',
        dbRole: 'admin',
        dbWorkspaceId: null,
        isPlatformManager: true,
      }),
    ).toMatchObject({ assignments: [], reports: [{ code: 'disabled_kept' }] });
    expect(
      compareAccess(
        { id: 'admin', role: 'admin', status: 'active', isPlatformManager: true, cloudWorkspaceId: null },
        [],
        'platform.settings.manage',
        { type: 'platform' },
      ),
    ).toMatchObject({ legacy: true, platform: false, match: false });
    expect(
      modulesFor([accessGrant({ userId: 'l', roleKey: 'learner', scopeType: 'platform', scopeId: '' })], 'l'),
    ).toEqual(['assessment']);
  });

  it('orders multi-class enrollments, enforces delete/disable/enable/import-credential guards & exact classId deadlines', async () => {
    expect(accountAccessInclude.classEnrollments.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    const sql = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../packages/database/prisma/migrations/20261228160000_scope_assessment_deadline_triggers_by_class/migration.sql',
      ),
      'utf8',
    );
    for (const needle of [
      'theory_assessment_cap_membership_deadline',
      'task."classId" = NEW."classId"',
      'theory_assessment_cap_class_deadline',
      'IF NEW."deletedAt" IS NOT NULL',
      'task."classId" = NEW."id"',
      'GREATEST(',
    ])
      expect(sql).toContain(needle);

    const now = Date.now();
    const future = new Date(now + 86_400_000);
    const past = new Date(now - 60_000);
    const mkCls = (id: string, expiresAt: Date) => ({
      id,
      name: id,
      code: id,
      deletedAt: null,
      expiresAt,
      cloudWorkspaceId: 'ws-1',
      cloudWorkspace: { id: 'ws-1', archivedAt: null, isReadOnly: false, accountUid: 'acc-1' },
    });
    const mkEnr = (id: string, exp: Date) => ({
      id: `enr-${id}`,
      classId: id,
      username: `stu-${id}`,
      normalizedUsername: `stu-${id}`,
      removedAt: null,
      legacyReviewRequired: false,
      class: mkCls(id, exp),
    });
    const baseUser: any = {
      id: 'learner-1',
      lifecycleType: 'class_managed',
      cloudWorkspaceId: 'ws-1',
      role: 'user',
      isPlatformManager: false,
      oidcIssuer: ISSUER,
      oidcSubject: 'sub-1',
      status: 'active',
      accountDeletedAt: null,
      identitySyncVersion: 1,
      credentialVersion: 1,
      identityActiveOperationId: null,
      identityDisabledByOperationId: null,
      accessBlockReasons: [],
      classTeacherSeats: [],
      roleAssignments: [
        {
          status: 'active',
          scopeType: 'platform',
          role: { key: 'learner', permissions: [{ permission: 'account.self.read' }] },
        },
      ],
      classEnrollments: [mkEnr('class-a', future), mkEnr('class-b', future)],
    };
    const perms = [
      'teaching.learner.disable',
      'teaching.learner.enable',
      'teaching.learner.reset_password',
      'teaching.learner.delete',
    ];
    const grants = [
      accessGrant({
        id: 'g1',
        userId: 'teacher-b',
        roleKey: 'teacher',
        permissions: perms,
        scopeType: 'class',
        scopeId: 'class-b',
      }),
      accessGrant({
        id: 'g2',
        userId: 'teacher-both',
        roleKey: 'teacher',
        permissions: perms,
        scopeType: 'workspace',
        scopeId: 'ws-1',
      }),
    ];
    expect([
      learnerAccountActions(baseUser, 'teacher-b', grants, new Set(['class-b'])).allowedActions.delete,
      learnerAccountActions(baseUser, 'teacher-both', grants, new Set(['class-a', 'class-b'])).allowedActions
        .delete,
    ]).toEqual([false, true]);
    const disB = {
      ...baseUser,
      status: 'disabled',
      identityDisabledByOperationId: 'op-dis-b',
      accessBlockReasons: [teacherDisableReason('class-b')],
    };
    expect(
      learnerAccountActions(disB, 'teacher-both', grants, new Set(['class-a'])).allowedActions,
    ).toMatchObject({ disable: false, enable: false });
    expect(
      learnerAccountActions(disB, 'teacher-b', grants, new Set(['class-b'])).allowedActions,
    ).toMatchObject({ disable: false, enable: true });
    expect(
      learnerAccountActions(
        { ...disB, classEnrollments: [baseUser.classEnrollments[0], mkEnr('class-b', past)] },
        'teacher-b',
        grants,
        new Set(['class-b']),
      ).allowedActions.enable,
    ).toBe(false);

    const op: any = {
      id: 'op-1',
      targetUserId: 'learner-1',
      type: 'learner_create',
      state: 'completed',
      issuer: ISSUER,
      externalSubject: 'sub-1',
      credentialVersion: 1,
      savedEncryptedCredential: 'enc',
      passwordSetAt: new Date(),
    };
    expect([
      importCredentialAvailable(op, baseUser, 'teacher-b', 'class-b'),
      importCredentialAvailable(op, baseUser, 'teacher-c', 'class-c'),
    ]).toEqual([true, false]);

    const expA = new Date(now + 7_200_000);
    const expB = new Date(now + 1_800_000);
    const makeTx = (bExp: Date) => ({
      $queryRaw: jest.fn(async () => [
        {
          id: 'learner-1',
          status: 'active',
          lifecycleType: 'class_managed',
          cloudWorkspaceId: 'ws-1',
          accountDeletedAt: null,
          accessBlockReasons: [],
          classDisabledByOperationId: null,
          identityDisabledByOperationId: null,
          oidcIssuer: ISSUER,
          oidcSubject: 'sub-1',
          enrollments: [
            {
              ...mkEnr('class-a', expA),
              class: { ...mkCls('class-a', expA), expiresAt: expA.toISOString() },
            },
            {
              ...mkEnr('class-b', bExp),
              class: { ...mkCls('class-b', bExp), expiresAt: bExp.toISOString() },
            },
          ],
          roles: [{ key: 'learner', permissions: ['module.assessment.access', 'learning.task.participate'] }],
          overrides: [],
          pendingPhases: [],
        },
      ]),
      theoryAssessmentAttempt: {
        findFirst: jest.fn(async () => ({
          taskId: 'task-b',
          startedAt: new Date(now - 60_000),
          deadline: new Date(now + 3_600_000),
          paperSnapshot: { paperVersionId: 'pv-1', questions: [{ id: 'q-1', type: 'practical' }] },
          participant: {
            task: {
              kind: 'practice',
              classId: 'class-b',
              opensAt: new Date(now - 120_000),
              closesAt: new Date(now + 3_600_000),
              paperVersionId: 'pv-1',
              questions: [{ id: 'q-1', type: 'practical' }],
              environmentLimit: 2,
              class: { expiresAt: bExp },
            },
          },
        })),
      },
    });
    const ok = await resolveLearnerInstanceTarget(makeTx(expB) as any, 'learner-1', 'ws-1', {
      attemptId: 'att-b',
      paperItemId: 'q-1',
    });
    expect([ok.classId, ok.deadline.toISOString()]).toEqual(['class-b', expB.toISOString()]);
    await expect(
      resolveLearnerInstanceTarget(makeTx(past) as any, 'learner-1', 'ws-1', {
        attemptId: 'att-b',
        paperItemId: 'q-1',
      }),
    ).rejects.toThrow(NotFoundException);

    const updAt = new Date(now - 60_000);
    const row = {
      id: 'inst-b',
      name: 'lab',
      status: 'running',
      cloudWorkspaceId: 'ws-1',
      cloudProvider: 'openstack',
      ownerUserId: 'learner-1',
      creatorUserId: 'learner-1',
      teachingAttemptId: 'att-b',
      teachingPaperItemId: 'q-1',
      instanceMode: 'single',
      singleInstanceConfig: {
        executionBackend: 'opentofu',
        hostKey: 'host',
        cloudAccountContextId: 'ctx-1',
        cloudAccountUid: 'acc-1',
        regionId: 'RegionOne',
      },
      singleInstanceBatchId: null,
      accessEntry: null,
      resourceSummary: { mode: 'opentofu', hostIds: { host: '22222222-2222-4222-8222-222222222222' } },
      powerControl: null,
      updatedAt: updAt,
      expiresAt: expA,
      lastJob: null,
      teachingAttempt: {
        userId: 'learner-1',
        state: 'in_progress',
        startedAt: updAt,
        deadline: expA,
        environmentCloseRequestedAt: null,
        participant: {
          revokedAt: null,
          task: {
            kind: 'practice',
            classId: 'class-b',
            paperVersionId: 'pv-1',
            publishedAt: updAt,
            opensAt: updAt,
            closesAt: expA,
            class: {
              deletedAt: null,
              cloudWorkspaceId: 'ws-1',
              expiresAt: expB,
              cloudWorkspace: { provider: 'openstack', accountUid: 'acc-1' },
            },
          },
        },
      },
      teachingPaperItem: { paperVersionId: 'pv-1', questionVersion: { type: 'practical' } },
    };
    const powerTx = {
      cloudAccountContext: {
        findMany: jest.fn(async () => [
          {
            id: 'ctx-1',
            accountUid: 'acc-1',
            cloudWorkspaceId: 'ws-1',
            provider: 'openstack',
            regionId: 'RegionOne',
            updatedAt: updAt,
          },
        ]),
      },
      provisionJob: { findMany: jest.fn(async () => []) },
      identityProvisioning: { findMany: jest.fn(async () => []) },
      platformUser: {
        findMany: jest.fn(async () => [
          {
            id: 'learner-1',
            status: 'active',
            lifecycleType: 'class_managed',
            cloudWorkspaceId: 'ws-1',
            accountDeletedAt: null,
            accessBlockReasons: [],
            oidcIssuer: ISSUER,
            oidcSubject: 'sub-1',
            roleAssignments: [
              {
                role: {
                  key: 'learner',
                  permissions: [
                    { permission: 'module.assessment.access' },
                    { permission: 'learning.task.participate' },
                  ],
                },
              },
            ],
            classEnrollments: [mkEnr('class-a', expA), mkEnr('class-b', expB)],
          },
        ]),
      },
    };
    expect(
      (
        await (new TeachingInstancesService({} as any, {} as any, {} as any) as any).powerFacts(
          powerTx,
          [row],
          'reboot',
          undefined,
          true,
        )
      ).get('inst-b').deadline,
    ).toBe(expB.getTime());
  });

  it('enforces PlatformAccountsService rename/delete/takeover, AuthorizationController lockout/escalation/overrides & consumer overrides', async () => {
    const mkUser = (id: string, loginUsername: string, extra: Record<string, unknown> = {}) => ({
      id,
      username: loginUsername,
      loginUsername,
      displayName: loginUsername,
      status: 'active',
      lifecycleType: 'staff',
      cloudWorkspaceId: null as string | null,
      selectedCloudWorkspaceId: null,
      oidcIssuer: ISSUER,
      oidcSubject: `sub-${id}`,
      accessBlockReasons: [],
      accountDeletedAt: null,
      identityProfileVersion: 1,
      identitySyncVersion: 1,
      credentialVersion: 1,
      identityActiveOperationId: null,
      classEnrollments: [],
      classTeacherSeats: [],
      permissionOverrides: [],
      roleAssignments: [],
      ...extra,
    });
    const mkAdminRole = (userId: string, id = `ra-${userId}`) => ({
      id,
      userId,
      roleId: 'role-platform_admin',
      scopeType: 'platform',
      scopeId: '',
      status: 'active',
      role: roleRow('platform_admin', '平台管理员'),
    });
    const mkAuthorRole = (userId: string, id = `ra-${userId}`) => ({
      id,
      userId,
      roleId: 'role-range_author',
      scopeType: 'workspace',
      scopeId: 'ws-1',
      status: 'active',
      role: roleRow('range_author', '靶场制作者'),
    });

    const buildAuthTx = (opts: { staffHasAuthor?: boolean; actorDenies?: string[] } = {}) => {
      const users = new Map<string, any>([
        [
          'admin-1',
          mkUser('admin-1', 'admin', {
            displayName: '管理员',
            roleAssignments: [mkAdminRole('admin-1')],
            permissionOverrides: (opts.actorDenies ?? []).map((p, i) => ({
              id: `ov-${i}`,
              userId: 'admin-1',
              permission: p,
              effect: 'deny',
              scopeType: 'platform',
              scopeId: '',
            })),
          }),
        ],
        [
          'staff-2',
          mkUser('staff-2', 'yym', {
            displayName: '杨老师',
            cloudWorkspaceId: 'ws-1',
            identityProfileVersion: 2,
            identitySyncVersion: 2,
            roleAssignments: opts.staffHasAuthor ? [mkAuthorRole('staff-2')] : [],
          }),
        ],
      ]);
      const ops = new Map<string, any>();
      const audits: any[] = [];
      const revoked: string[] = [];
      const counts = { overrides: 0, teachers: 0, memberships: 0, logins: 0, creds: 0 };
      const matchText = (a: string | null | undefined, c: any) =>
        !c
          ? true
          : typeof c === 'string'
            ? a === c
            : c.mode === 'insensitive'
              ? (a ?? '').toLowerCase() === c.equals.toLowerCase()
              : a === c.equals;
      const tx: any = {
        $executeRaw: jest.fn(async () => 0),
        platformUser: {
          findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => {
            const u = users.get(where.id);
            if (!u) throw new Error('not found');
            return u;
          }),
          findFirst: jest.fn(
            async ({ where }: any) =>
              [...users.values()].find(
                (u) =>
                  !(where.id?.not && u.id === where.id.not) &&
                  !(typeof where.id === 'string' && u.id !== where.id) &&
                  matchText(u.loginUsername, where.loginUsername) &&
                  matchText(u.username, where.username) &&
                  (!where.cloudWorkspaceId || u.cloudWorkspaceId === where.cloudWorkspaceId),
              ) ?? null,
          ),
          findMany: jest.fn(async ({ where }: any) =>
            [...users.values()].filter(
              (u) =>
                (!where?.lifecycleType || u.lifecycleType === where.lifecycleType) &&
                (!where?.roleAssignments?.some?.role?.key ||
                  u.roleAssignments.some(
                    (a: any) => a.status === 'active' && a.role.key === where.roleAssignments.some.role.key,
                  )),
            ),
          ),
          count: jest.fn(async ({ where }: any) => (where?.id ? (users.has(where.id) ? 1 : 0) : 1)),
          update: jest.fn(async ({ where, data }: any) => {
            const next = { ...users.get(where.id) };
            for (const [k, v] of Object.entries(data))
              next[k] =
                v && typeof v === 'object' && 'increment' in (v as any)
                  ? (next[k] ?? 0) + (v as any).increment
                  : v;
            users.set(where.id, next);
            return next;
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            const u = users.get(where.id);
            if (!u) return { count: 0 };
            users.set(where.id, { ...u, ...data });
            return { count: 1 };
          }),
        },
        identityProvisioning: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
        classIdentityOperation: { count: jest.fn(async () => 0) },
        identityAccountOperation: {
          findUnique: jest.fn(async ({ where }: any) => ops.get(where.id) ?? null),
          findUniqueOrThrow: jest.fn(async ({ where }: any) => ops.get(where.id)),
          findFirst: jest.fn(async () => null),
          findMany: jest.fn(async () => [...ops.values()]),
          count: jest.fn(async () => 0),
          create: jest.fn(async ({ data }: any) => {
            const op = {
              state: 'queued',
              stage: 'intent',
              errorCode: null,
              executionToken: null,
              leaseExpiresAt: null,
              createdAt: new Date(),
              updatedAt: new Date(),
              ...data,
            };
            ops.set(op.id, op);
            return op;
          }),
          update: jest.fn(async ({ where, data }: any) => {
            const op = { ...ops.get(where.id), ...data, updatedAt: new Date() };
            ops.set(where.id, op);
            return op;
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            if (where.targetUserId) {
              counts.creds += 1;
              return { count: 1 };
            }
            const op = ops.get(where.id);
            if (!op) return { count: 0 };
            ops.set(where.id, { ...op, ...data, updatedAt: new Date() });
            return { count: 1 };
          }),
        },
        userRoleAssignment: {
          findMany: jest.fn(async ({ where }: any) => {
            const u = where?.userId ? users.get(where.userId) : null;
            return u ? u.roleAssignments.map((a: any) => ({ ...a, user: { status: u.status } })) : [];
          }),
          groupBy: jest.fn(async () => []),
          update: jest.fn(async () => ({})),
          upsert: jest.fn(async () => ({})),
          updateMany: jest.fn(async ({ where }: any) => {
            const u = users.get(where.userId);
            if (u)
              u.roleAssignments = u.roleAssignments.map((a: any) => {
                revoked.push(a.id);
                return { ...a, status: 'revoked' };
              });
            return { count: 1 };
          }),
        },
        userPermissionOverride: {
          findMany: jest.fn(async ({ where }: any) => {
            const u = where?.userId ? users.get(where.userId) : null;
            return u ? u.permissionOverrides.map((o: any) => ({ ...o, user: { status: u.status } })) : [];
          }),
          deleteMany: jest.fn(async ({ where }: any) => {
            counts.overrides += 1;
            const u = where?.userId ? users.get(where.userId) : null;
            if (u) u.permissionOverrides = [];
            return { count: 1 };
          }),
          createMany: jest.fn(async ({ data }: any) => {
            const u = users.get(data[0].userId);
            if (u) u.permissionOverrides = data.map((d: any, i: number) => ({ id: `new-${i}`, ...d }));
            return { count: data.length };
          }),
        },
        platformRole: {
          findMany: jest.fn(async () => [
            { ...roleRow('platform_admin', '平台管理员'), _count: { assignments: 1 } },
            { ...roleRow('range_author', '靶场制作者'), _count: { assignments: 0 } },
          ]),
          findUnique: jest.fn(async () => roleRow('range_author', '靶场制作者')),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        cloudWorkspace: {
          findFirst: jest.fn(async () => ({ id: 'ws-1' })),
          findUnique: jest.fn(async () => ({ id: 'ws-1', archivedAt: null })),
        },
        classTeacher: {
          deleteMany: jest.fn(async () => {
            counts.teachers += 1;
            return { count: 1 };
          }),
        },
        workspaceMembership: {
          deleteMany: jest.fn(async () => {
            counts.memberships += 1;
            return { count: 1 };
          }),
          upsert: jest.fn(async () => ({})),
        },
        learnerLoginContext: {
          deleteMany: jest.fn(async () => {
            counts.logins += 1;
            return { count: 1 };
          }),
        },
        teachingClass: { findMany: jest.fn(async () => []) },
        platformAuditEvent: {
          create: jest.fn(async ({ data }: any) => {
            audits.push(data);
            return data;
          }),
          findMany: jest.fn(async () => []),
        },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
      };
      return { tx, users, audits, revoked, counts };
    };
    const buildAcc = () => {
      const b = buildAuthTx({ staffHasAuthor: true });
      const directory = {
        updateProfile: jest.fn(async () => undefined),
        logout: jest.fn(async () => undefined),
        deleteUser: jest.fn(async () => undefined),
      } as unknown as KeycloakAccountProvisioner;
      return {
        ...b,
        service: new PlatformAccountsService(b.tx, new PlatformAccessService(b.tx), directory),
        directory,
      };
    };
    const buildCtrl = (actorDenies: string[] = []) => {
      const b = buildAuthTx({ actorDenies });
      const acc = new PlatformAccessService(b.tx);
      jest.spyOn(acc, 'ensurePresetRoles').mockResolvedValue(undefined);
      return { ctrl: new AuthorizationController(acc, b.tx), users: b.users };
    };

    const h = buildAcc();
    await expect(
      h.service.update(adminReq(), 'staff-2', {
        username: 'bad name!',
        displayName: '杨老师',
        expectedVersion: 2,
      }),
    ).rejects.toThrow(BadRequestException);
    for (const dup of ['admin', 'ADMIN'])
      await expect(
        h.service.update(adminReq(), 'staff-2', { username: dup, displayName: '杨老师', expectedVersion: 2 }),
      ).rejects.toThrow(ConflictException);
    const renamed = await h.service.update(adminReq(), 'staff-2', {
      operationId: 'op-rename-001',
      username: 'Yym_New',
      displayName: '杨新名',
      expectedVersion: 2,
    });
    expect(h.directory.updateProfile).toHaveBeenCalledWith('sub-staff-2', '杨新名', 'yym_new');
    expect((renamed as { loginUsername?: string }).loginUsername).toBe('yym_new');
    expect(h.audits.find((a) => a.action === 'platform_account_profile')?.changes).toMatchObject({
      before: { username: 'yym', displayName: '杨老师' },
      after: { username: 'yym_new', displayName: '杨新名' },
    });

    const h503 = buildAcc();
    (h503.directory.updateProfile as jest.Mock).mockRejectedValueOnce(
      new ServiceUnavailableException('Keycloak 503'),
    );
    await expect(
      h503.service.update(adminReq(), 'staff-2', {
        operationId: 'op-rename-503',
        username: 'yym_503',
        displayName: '杨新名',
        expectedVersion: 2,
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    const hDel = buildAcc();
    await expect(hDel.service.remove(adminReq('admin-1'), 'admin-1')).rejects.toThrow(ConflictException);
    hDel.users.set(
      'admin-2',
      mkUser('admin-2', 'admin2', { roleAssignments: [mkAdminRole('admin-2', 'ra-a2')] }),
    );
    const origFindMany = hDel.tx.platformUser.findMany;
    hDel.tx.platformUser.findMany = jest.fn(async () => [hDel.users.get('admin-2')]);
    await expect(hDel.service.remove(adminReq('admin-1'), 'admin-2')).rejects.toThrow(
      '必须保留至少一位有效的平台管理员',
    );
    expect(hDel.directory.deleteUser).not.toHaveBeenCalled();
    hDel.tx.platformUser.findMany = origFindMany;

    const callOrder: string[] = [];
    let teacherPresent = true;
    hDel.tx.teachingClass.findMany = jest.fn(async () => {
      callOrder.push('findMany');
      return teacherPresent
        ? [
            {
              id: 'cls-sole',
              name: '渗透一班',
              cloudWorkspaceId: 'ws-1',
              deletedAt: null,
              teachers: [
                {
                  user: {
                    ...hDel.users.get('staff-2'),
                    workspaceMemberships: [{ cloudWorkspaceId: 'ws-1' }],
                  },
                },
              ],
            },
          ]
        : [];
    });
    hDel.tx.teachingClass.update = jest.fn(async ({ where, data }: any) => {
      callOrder.push(`update:${where.id}:${data.takeoverRequired}`);
      return { id: where.id, ...data };
    });
    hDel.tx.classTeacher.deleteMany = jest.fn(async () => {
      callOrder.push('deleteMany');
      teacherPresent = false;
      hDel.counts.teachers += 1;
      return { count: 1 };
    });
    expect(await hDel.service.remove(adminReq('admin-1'), 'staff-2')).toEqual({
      id: 'staff-2',
      deleted: true,
    });
    expect([hDel.revoked, hDel.counts, callOrder]).toEqual([
      ['ra-staff-2'],
      { overrides: 1, teachers: 1, memberships: 1, logins: 1, creds: 1 },
      ['findMany', 'update:cls-sole:true', 'deleteMany'],
    ]);
    expect(hDel.users.get('staff-2')).toMatchObject({
      status: 'disabled',
      accountDeletedAt: expect.any(Date),
      accessBlockReasons: expect.arrayContaining(['account_deleted']),
    });
    expect(hDel.audits.find((a) => a.action === 'platform_account_delete')?.changes?.affectedClasses).toEqual(
      [{ id: 'cls-sole', name: '渗透一班' }],
    );

    const hList = buildAcc();
    const cls = {
      id: 'cls-1',
      name: '渗透一班',
      code: 'C01',
      cloudWorkspaceId: 'ws-1',
      deletedAt: null,
      expiresAt: null,
    };
    hList.users.get('admin-1').classTeacherSeats = [{ classId: 'cls-1', userId: 'admin-1', class: cls }];
    hList.users
      .get('admin-1')
      .roleAssignments.push({
        id: 'ra-at',
        userId: 'admin-1',
        roleId: 'role-teacher',
        scopeType: 'class',
        scopeId: 'cls-1',
        status: 'active',
        role: roleRow('teacher', '老师'),
      });
    hList.tx.teachingClass.findMany = jest.fn(async () => [cls]);
    expect(
      (await hList.service.list(adminReq('admin-1'), { view: 'platform', workspaceId: 'ws-1' })).items
        .find((i: any) => i.id === 'admin-1')!
        .assignments.map((a: any) => a.roleKey),
    ).toEqual(['platform_admin', 'teacher']);
    expect(
      (
        await hList.service.detail(adminReq('admin-1'), 'admin-1', { view: 'directory', workspaceId: 'ws-1' })
      ).assignments.map((a: any) => a.roleKey),
    ).toEqual(['platform_admin', 'teacher']);

    // AuthorizationController lockout, escalation, lifecycle/workspace boundaries & override save
    const { ctrl, users } = buildCtrl();
    expect(CORE_PLATFORM_ADMIN_PERMISSIONS).toContain('platform.settings.manage');
    await expect(ctrl.updateAccountAccess(adminReq(), 'admin-1', { roles: [] })).rejects.toThrow(
      ConflictException,
    );
    await expect(
      ctrl.updateAccountAccess(adminReq(), 'admin-1', {
        permissionOverrides: [{ permission: 'iam.role.assign', effect: 'deny' }],
      }),
    ).rejects.toThrow(ConflictException);
    await expect(
      ctrl.updateAccountAccess(adminReq(), 'admin-1', {
        permissionOverrides: [{ permission: 'platform.settings.manage', effect: 'deny' }],
      }),
    ).rejects.toThrow(ConflictException);
    await expect(
      buildCtrl(['range.image.delete']).ctrl.updateAccountAccess(adminReq(), 'staff-2', {
        permissionOverrides: [{ permission: 'range.image.delete', effect: 'grant' }],
      }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      buildCtrl(['range.image.delete']).ctrl.updateAccountAccess(adminReq(), 'admin-1', {
        permissionOverrides: [],
      }),
    ).rejects.toThrow(ForbiddenException);
    const esc3 = buildCtrl(['range.image.delete']);
    esc3.users.get('staff-2').roleAssignments = [mkAuthorRole('staff-2', 'ra-2')];
    esc3.users.get('staff-2').permissionOverrides = [
      {
        id: 'ov-s2',
        userId: 'staff-2',
        permission: 'range.image.delete',
        effect: 'deny',
        scopeType: 'platform',
        scopeId: '',
      },
    ];
    await expect(
      esc3.ctrl.updateAccountAccess(adminReq(), 'staff-2', { permissionOverrides: [] }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      buildCtrl(['range.image.delete']).ctrl.assign(adminReq(), {
        userId: 'staff-2',
        roleKey: 'range_author',
        scopeType: 'workspace',
        scopeId: 'ws-1',
      }),
    ).rejects.toThrow(ForbiddenException);

    users.set(
      'learner-1',
      mkUser('learner-1', 'stu1', { lifecycleType: 'class_managed', cloudWorkspaceId: 'ws-1' }),
    );
    users.set('staff-unbound', mkUser('staff-unbound', 'unbound'));
    for (const [uid, perm] of [
      ['staff-2', 'learning.task.participate'],
      ['learner-1', 'range.image.read'],
      ['staff-unbound', 'range.image.read'],
    ] as const) {
      await expect(
        ctrl.updateAccountAccess(adminReq(), uid, {
          permissionOverrides: [{ permission: perm, effect: 'grant' }],
        }),
      ).rejects.toThrow(ConflictException);
    }
    const saved = await ctrl.updateAccountAccess(adminReq(), 'staff-2', {
      permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }],
    });
    expect(saved.effectivePermissions).toContain('range.image.read');
    const [roles, perms] = await Promise.all([ctrl.roles(adminReq(), {}), ctrl.permissions(adminReq())]);
    expect([
      (roles as any[])[0].permissions.includes('teaching.grade.publish'),
      (roles as any[])[0].permissions.length,
    ]).toEqual([false, perms.length]);

    // Consumer overrides across CloudWorkspaces, MCP, teachingScope, authorizedClassScope & auditDetails
    const overrides = new Map<string, any[]>();
    const assignments = new Map<string, any[]>([
      [
        'admin-1',
        [
          {
            id: 'ra-a1',
            userId: 'admin-1',
            roleId: 'role-platform_admin',
            scopeType: 'platform',
            scopeId: '',
            status: 'active',
            role: roleRow('platform_admin', '平台管理员'),
            user: { status: 'active' },
          },
        ],
      ],
      [
        'user-1',
        [
          {
            id: 'ra-u1',
            userId: 'user-1',
            roleId: 'role-teacher',
            scopeType: 'workspace',
            scopeId: 'ws-1',
            status: 'active',
            role: roleRow('teacher', '老师'),
            user: { status: 'active' },
          },
        ],
      ],
    ]);
    const cPrisma: any = {
      platformUser: {
        findUnique: jest.fn(async ({ where }: any) => ({
          id: where.id,
          status: 'active',
          lifecycleType: 'staff',
          cloudWorkspaceId: where.id === 'user-1' ? 'ws-1' : null,
          selectedCloudWorkspaceId: 'ws-1',
          oidcIssuer: ISSUER,
          oidcSubject: `sub-${where.id}`,
          accessBlockReasons: [],
          accountDeletedAt: null,
          classEnrollments: [],
        })),
      },
      userRoleAssignment: {
        findMany: jest.fn(async ({ where }: any) => assignments.get(where.userId) ?? []),
      },
      userPermissionOverride: {
        findMany: jest.fn(async ({ where }: any) => overrides.get(where.userId) ?? []),
      },
      cloudWorkspace: {
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => ({
          id: 'ws-1',
          provider: 'alibaba_cloud',
          accountUid: 'uid-1',
          displayName: '空间一',
          isReadOnly: false,
          archivedAt: null,
          activeCloudAccountContextId: 'ctx-1',
        })),
      },
      cloudAccountContext: {
        findMany: jest.fn(async () => [
          {
            id: 'ctx-1',
            cloudWorkspaceId: 'ws-1',
            provider: 'alibaba_cloud',
            accountUid: 'uid-1',
            displayName: '默认',
            regionId: 'cn-hangzhou',
            zoneId: 'cn-hangzhou-a',
            imageImportBucket: '',
            providerConfig: null,
            status: 'ready',
            bucketStatus: 'ready',
            lastVerifiedAt: null,
          },
        ]),
      },
      identityProvisioning: { findFirst: jest.fn(async () => null) },
      workspaceMembership: { findUnique: jest.fn(async () => null) },
    };
    const cAccess = new PlatformAccessService(cPrisma);
    const workspaces = new CloudWorkspacesService(cPrisma, undefined, cAccess);
    const admin = {
      id: 'admin-1',
      username: 'admin',
      role: 'admin' as const,
      isPlatformManager: true,
      cloudWorkspaceId: null,
    };
    overrides.set('admin-1', [
      {
        id: 'ov1',
        userId: 'admin-1',
        permission: 'platform.settings.manage',
        effect: 'deny',
        scopeType: 'platform',
        scopeId: '',
        user: { status: 'active' },
      },
    ]);
    await expect(workspaces.list(admin)).rejects.toThrow(ForbiddenException);
    overrides.set('admin-1', [
      {
        id: 'ov2',
        userId: 'admin-1',
        permission: 'module.range.access',
        effect: 'deny',
        scopeType: 'platform',
        scopeId: '',
        user: { status: 'active' },
      },
    ]);
    expect(await workspaces.current(admin, 'ws-1')).toMatchObject({
      contexts: [],
      capabilities: { provisioning: false },
    });
    overrides.set('user-1', [
      {
        id: 'ov3',
        userId: 'user-1',
        permission: 'module.range.access',
        effect: 'grant',
        scopeType: 'workspace',
        scopeId: 'ws-1',
        user: { status: 'active' },
      },
    ]);
    expect(
      (
        await workspaces.current(
          {
            id: 'user-1',
            username: 'teacher',
            role: 'user',
            isPlatformManager: false,
            cloudWorkspaceId: 'ws-1',
          },
          'ws-1',
        )
      )?.capabilities.provisioning,
    ).toBe(true);

    const tool = getMcpToolCatalogEntry('range_template_list')!;
    expect([
      canAccessMcpTool(tool, {
        rbacMode: 'enforce',
        isPlatformManager: true,
        permissions: ['module.workbench.access'],
      }),
      canAccessMcpTool(tool, {
        rbacMode: 'enforce',
        isPlatformManager: true,
        permissions: [...tool.requiredPermissions],
      }),
    ]).toEqual([false, true]);
    const mcpCfg = await new McpManagementService(
      {
        mcpRuntimeConfig: { findUnique: jest.fn(async () => null) },
        platformUser: {
          findUnique: jest.fn(async () => ({
            id: 'admin-1',
            displayName: '管理员',
            loginUsername: 'admin',
            username: 'admin',
          })),
        },
      } as any,
      {
        summarize: jest.fn(async () => ({
          rbacMode: 'enforce',
          roles: [{ id: 'r1', name: '平台管理员' }],
          permissions: ['module.workbench.access', 'platform.mcp.use'],
          permissionGrants: [
            {
              scopeType: 'platform',
              scopeId: '',
              permissions: ['module.workbench.access', 'platform.mcp.use'],
            },
          ],
        })),
        platformAdmin: jest.fn(async () => true),
      } as any,
    ).getConfig(adminReq(), async () => ({
      reachable: true,
      ok: true,
      mcpEnabled: true,
      error: null,
      checkedAt: new Date().toISOString(),
    }));
    expect(mcpCfg.canManage).toBe(false);

    overrides.set('admin-1', [
      {
        id: 'ov4',
        userId: 'admin-1',
        permission: 'teaching.class.manage',
        effect: 'deny',
        scopeType: 'platform',
        scopeId: '',
        user: { status: 'active' },
      },
    ]);
    const tScope = await cAccess.teachingScope(
      { id: 'admin-1', role: 'admin', isPlatformManager: true },
      'ws-1',
    );
    expect([
      tScope.allows('teaching.class.manage', 'cls-1'),
      tScope.allows('teaching.class.read', 'cls-1'),
    ]).toEqual([false, true]);

    const clsSvc = new TeachingClassService(
      {} as never,
      {
        teachingScope: jest.fn().mockResolvedValue({
          allows: (p: string, c?: string) => p === 'teaching.paper.read' && c === 'class-1',
          member: true,
          platformAdmin: false,
          workspaceWide: false,
          userStatus: 'active',
          userWorkspaceId: 'ws-1',
          grants: [
            { scopeType: 'class', scopeId: 'class-1', permissions: ['teaching.paper.read'], effect: 'allow' },
            { scopeType: 'class', scopeId: 'class-2', permissions: ['teaching.paper.read'], effect: 'allow' },
          ],
        }),
      } as never,
    );
    jest.spyOn(clsSvc as never, 'workspace' as never).mockResolvedValue({ id: 'ws-1' } as never);
    expect(
      (
        await clsSvc.authorizedClassScope(
          { id: 'teacher-1', role: 'user' } as never,
          'ws-1',
          ['teaching.paper.read'],
          false,
          {} as never,
        )
      ).where.AND,
    ).toEqual([{ id: { in: ['class-1'] } }]);
    const denyCls = new TeachingClassService(
      {} as never,
      {
        teachingScope: jest
          .fn()
          .mockResolvedValue({
            allows: () => false,
            member: true,
            platformAdmin: false,
            workspaceWide: false,
            userStatus: 'active',
            userWorkspaceId: 'ws-1',
            grants: [
              {
                scopeType: 'class',
                scopeId: 'class-1',
                permissions: ['teaching.paper.read'],
                effect: 'allow',
              },
            ],
          }),
      } as never,
    );
    jest.spyOn(denyCls as never, 'workspace' as never).mockResolvedValue({ id: 'ws-1' } as never);
    await expect(
      denyCls.authorizedClassScope(
        { id: 'teacher-1', role: 'user' } as never,
        'ws-1',
        ['teaching.paper.read'],
        false,
        {} as never,
      ),
    ).rejects.toThrow(ForbiddenException);

    expect(
      auditDetails(
        {
          userId: 'staff-2',
          before: {
            roles: [{ roleKey: 'teacher', scopeType: 'workspace', scopeId: 'ws-1' }],
            permissionOverrides: [],
          },
          after: {
            roles: [
              { roleKey: 'teacher', scopeType: 'workspace', scopeId: 'ws-1' },
              { roleKey: 'range_author', scopeType: 'workspace', scopeId: 'ws-1' },
            ],
            permissionOverrides: [
              { permission: 'range.image.read', effect: 'grant' },
              { permission: 'invalid.perm', effect: 'grant' },
            ],
          },
        },
        'platform_account',
      ),
    ).toEqual({
      before: { roles: [{ roleKey: 'teacher', scopeType: 'workspace' }], permissionOverrides: [] },
      after: {
        roles: [
          { roleKey: 'teacher', scopeType: 'workspace' },
          { roleKey: 'range_author', scopeType: 'workspace' },
        ],
        permissionOverrides: [{ permission: 'range.image.read', effect: 'grant' }],
      },
    });
  });

  it('enforces Keycloak updateProfile editUsernameAllowed, R0.4 deletion/protection & R1.2 creation HTTP fault boundaries', async () => {
    // updateProfile auto-enable editUsernameAllowed + 409 conflict
    let editEnabled = false;
    let currentUsername = 'old-name';
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const m = init?.method ?? 'GET';
      if (url.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 300 });
      if (url.endsWith('/admin/realms/cyber-range') && m === 'PUT') {
        if (JSON.parse(String(init?.body)).editUsernameAllowed) editEnabled = true;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/users/sub-1') && m === 'PUT') {
        const b = JSON.parse(String(init?.body));
        if (b.username === 'taken-name')
          return Response.json({ errorMessage: 'User exists' }, { status: 409 });
        if (editEnabled && b.username) currentUsername = b.username;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/users/sub-1') && m === 'GET')
        return Response.json({
          id: 'sub-1',
          username: currentUsername,
          firstName: 'New Name',
          enabled: true,
        });
      return new Response(null, { status: 404 });
    });
    const prov = new KeycloakAccountProvisioner();
    await prov.updateProfile('sub-1', 'New Name', 'new-name');
    expect([editEnabled, currentUsername]).toEqual([true, 'new-name']);
    await expect(prov.updateProfile('sub-1', 'Name', 'taken-name')).rejects.toThrow(ConflictException);
    fetchSpy.mockRestore();

    // Fake Keycloak HTTP server for R0.4 & R1.2
    const subject = 'frozen/subject +中文';
    const identityPath = `/admin/realms/r04/users/${encodeURIComponent(subject)}`;
    let identityStatus = 200;
    let deleteStatus = 204;
    let malformedMappings = false;
    let emptyClients = false;
    let inheritedAdmin = false;
    let createStatus = 201;
    let location: string | undefined = '/admin/realms/r04/users/frozen-subject';
    let disconnectAfterCreate = false;
    let identity: Record<string, unknown> = {
      id: subject,
      username: 'ordinary-learner',
      firstName: '学员',
      enabled: true,
    };
    const creations: Array<Record<string, unknown>> = [];

    const kc = await startFakeKeycloakServer({
      realm: 'r04',
      async customHandler(req, res, { calls, reply, readBody }) {
        const p = req.url ?? '/';
        calls.push({ method: req.method ?? 'GET', path: p });
        if (p === '/token') {
          reply(200, { access_token: 'synthetic-directory-only', expires_in: 120 });
          return true;
        }
        if (p === identityPath && req.method === 'DELETE') {
          reply(deleteStatus);
          return true;
        }
        if (p === identityPath && req.method === 'GET') {
          reply(identityStatus, identityStatus === 200 ? identity : { error: 'synthetic-directory-error' });
          return true;
        }
        if (p.includes('/role-mappings')) {
          if (malformedMappings) reply(200, { unexpected: 'mapping-shape' });
          else if (p.endsWith('/clients/realm-management-id/composite'))
            reply(
              200,
              inheritedAdmin
                ? [
                    {
                      id: 'inherited-user-manager',
                      name: 'manage-users',
                      clientRole: true,
                      containerId: 'realm-management-id',
                    },
                  ]
                : [],
            );
          else reply(200, p.endsWith('/role-mappings') ? { realmMappings: [], clientMappings: {} } : []);
          return true;
        }
        if (p.startsWith('/admin/realms/r04/clients')) {
          reply(200, emptyClients ? [] : [{ id: 'realm-management-id', clientId: 'realm-management' }]);
          return true;
        }
        if (req.method === 'POST' && p === '/admin/realms/r04/users') {
          creations.push(JSON.parse(await readBody()));
          if (disconnectAfterCreate) {
            req.socket.destroy();
            return true;
          }
          if (location !== undefined) res.setHeader('Location', location);
          reply(createStatus, { detail: 'directory-private-error-details' });
          return true;
        }
        return false;
      },
    });
    try {
      Object.assign(process.env, {
        KEYCLOAK_PROVISIONER_CLIENT_ID: 'r04-provisioner',
        KEYCLOAK_PROVISIONER_CLIENT_SECRET: 'synthetic-directory-secret',
        OIDC_UNIFIED_CLIENT_ID: 'web-client',
        OIDC_TOKEN_ENDPOINT: kc.tokenUrl,
        KEYCLOAK_ADMIN_BASE_URL: kc.baseUrl,
        KEYCLOAK_REALM: 'r04',
      });
      const dir = () => new KeycloakAccountProvisioner();
      await dir().deleteUser(subject);
      identityStatus = 404;
      await expect(dir().getUser(subject)).rejects.toBeInstanceOf(NotFoundException);
      deleteStatus = 404;
      await expect(dir().deleteUser(subject)).resolves.toBeUndefined();
      for (const s of [401, 403, 500]) {
        identityStatus = s;
        const e = await dir()
          .getUser(subject)
          .catch((v) => v);
        expect(e).toBeInstanceOf(ServiceUnavailableException);
        expect(String(e)).not.toMatch(/synthetic-directory-(secret|only|error)/);
        deleteStatus = s;
        await expect(dir().deleteUser(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
      }
      identityStatus = 200;
      identity = {
        id: subject,
        username: 'svc',
        firstName: 'svc',
        enabled: true,
        serviceAccountClientId: 'automation-client',
      };
      expect(await dir().learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
      identity = { id: subject, username: 'ordinary', firstName: '学员', enabled: true };
      inheritedAdmin = true;
      expect(await dir().learnerIdentity(subject)).toMatchObject({ protectedIdentity: true });
      inheritedAdmin = false;
      malformedMappings = true;
      await expect(dir().learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);
      malformedMappings = false;
      emptyClients = true;
      await expect(dir().learnerIdentity(subject)).rejects.toBeInstanceOf(ServiceUnavailableException);

      const input = {
        username: 'stable-technical-account',
        displayName: '中文学员',
        temporaryPassword: '=中文🔐  +密碼\t123!',
      };
      expect(await dir().createUser(input)).toEqual({ id: 'frozen-subject' });
      expect(creations[0]).toEqual({
        username: input.username,
        enabled: true,
        firstName: input.displayName,
        requiredActions: [],
        credentials: [{ type: 'password', value: input.temporaryPassword, temporary: false }],
      });
      for (const s of [400, 409]) {
        createStatus = s;
        await expect(dir().createUser(input)).rejects.toBeInstanceOf(
          s === 400 ? BadRequestException : ConflictException,
        );
      }
      for (const s of [401, 403, 503]) {
        createStatus = s;
        const e = await dir()
          .createUser(input)
          .catch((v) => v);
        expect(e).toBeInstanceOf(ServiceUnavailableException);
        expect(String(e)).not.toMatch(/directory-private|synthetic-directory|中文🔐/);
      }
      createStatus = 201;
      location = undefined;
      await expect(dir().createUser(input)).rejects.toBeInstanceOf(ServiceUnavailableException);
      disconnectAfterCreate = true;
      await expect(dir().createUser(input)).rejects.toBeInstanceOf(IdentityDirectoryTimeout);
    } finally {
      await kc.close();
    }
  });
});
