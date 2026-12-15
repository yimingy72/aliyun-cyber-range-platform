import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { SessionUserProfile } from '../src/admin/admin-user-auth';
import { internallyAuthorizedRoute, isWorkbenchResourceRoute } from '../src/authorization/api-permissions';
import { PlatformAccessService } from '../src/authorization/platform-access.service';
import { WorkbenchHomeService } from '../src/workbench/workbench-home.service';

const issuer = 'http://workbench-unit.invalid/realms/test';

function makeGrant(userId: string, roleKey: string, permissions: string[], scopeType: 'platform' | 'workspace' = 'workspace', scopeId = 'space-a') {
  return {
    id: `grant-${roleKey}-${scopeId}`,
    userId,
    scopeType,
    scopeId: scopeType === 'platform' ? '' : scopeId,
    status: 'active',
    role: { key: roleKey, permissions: permissions.map(permission => ({ permission })) },
    user: { status: 'active' },
  };
}

function makeFixture({
  manager = true,
  permissions = [
    'module.workbench.access',
    'module.range.access',
    'range.template.read',
    'range.template.private.read',
    'range.image.read',
    'range.image.private.read',
    'platform.settings.manage',
  ],
  activeContextId = 'ctx-a',
  selectedCloudWorkspaceId = 'space-a',
}: {
  manager?: boolean;
  permissions?: string[];
  activeContextId?: string | null;
  selectedCloudWorkspaceId?: string | null;
} = {}) {
  const actorId = manager ? 'admin-1' : 'author-1';
  const session: SessionUserProfile = {
    id: actorId,
    username: manager ? 'admin' : 'author',
    role: manager ? 'admin' : 'user',
    isPlatformManager: manager,
    cloudWorkspaceId: 'space-a',
  };

  const prisma = {
    platformUser: {
      findUnique: jest.fn().mockResolvedValue({
        id: actorId,
        username: session.username,
        status: 'active',
        lifecycleType: 'staff',
        accountDeletedAt: null,
        accessBlockReasons: [],
        classEnrollments: [],
        oidcIssuer: issuer,
        oidcSubject: `sub-${actorId}`,
        cloudWorkspaceId: 'space-a',
        selectedCloudWorkspaceId,
      }),
      findMany: jest.fn().mockResolvedValue([
        { id: 'admin-1', username: 'admin' },
        { id: 'author-1', username: 'author' },
      ]),
    },
    identityProvisioning: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    userRoleAssignment: {
      findMany: jest.fn().mockResolvedValue([
        makeGrant(
          actorId,
          manager ? 'platform_admin' : 'custom_author',
          permissions,
          manager ? 'platform' : 'workspace',
          'space-a',
        ),
      ]),
    },
    workspaceMembership: {
      findUnique: jest.fn().mockResolvedValue({ id: 'member-1' }),
    },
    cloudWorkspace: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'space-a',
        archivedAt: null,
        activeCloudAccountContextId: activeContextId,
      }),
    },
    cloudAccountContext: {
      findFirst: jest.fn().mockResolvedValue(activeContextId ? { regionId: 'cn-hangzhou' } : null),
    },
    rangeTemplate: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    platformImageAsset: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    imageImportJob: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    teachingClass: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ total: BigInt(0) }]),
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma));

  const access = new PlatformAccessService(prisma as never);
  const workspaces = {
    resolve: jest.fn().mockResolvedValue({
      cloudWorkspaceId: 'space-a',
      provider: 'alibaba_cloud',
      accountUid: 'account-a',
      isReadOnly: false,
    }),
  };

  const service = new WorkbenchHomeService(prisma as never, access, workspaces as never);
  return { service, prisma, session, workspaces };
}

describe('WorkbenchHomeService material search & pagination', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.PLATFORM_RBAC_MODE = 'enforce';
    process.env.OIDC_ISSUER = issuer;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.clearAllMocks();
  });

  it('registers workbench template and image routes as internally authorized GET workbench routes', () => {
    expect(isWorkbenchResourceRoute('/admin/workbench/templates')).toBe(true);
    expect(isWorkbenchResourceRoute('/admin/workbench/images')).toBe(true);
    expect(internallyAuthorizedRoute('GET', '/admin/workbench/templates')).toBe(true);
    expect(internallyAuthorizedRoute('GET', '/admin/workbench/images')).toBe(true);
    expect(internallyAuthorizedRoute('POST', '/admin/workbench/templates')).toBe(false);
    expect(internallyAuthorizedRoute('POST', '/admin/workbench/images')).toBe(false);
  });

  it('paginates templates with default pageSize 10, searches name/description case-insensitively with trim, and clamps out-of-bounds pages', async () => {
    const { service, prisma, session } = makeFixture({ manager: true });
    const createdAt = new Date('2026-12-11T10:34:00Z');
    prisma.rangeTemplate.count.mockResolvedValueOnce(12);
    prisma.rangeTemplate.findMany.mockResolvedValueOnce([
      {
        id: 'tpl-11',
        name: '北京联通培训',
        slug: 'beijing-unicom',
        description: '按12月10日回收前生效拓扑恢复',
        createdBy: 'admin',
        creatorUserId: 'admin-1',
        ownerUserId: 'admin-1',
        visibility: 'platform',
        createdAt,
        revision: 3,
        currentPublishedVersionId: 'ver-1',
      },
    ]);

    const clamped = await service.getTemplatePage(session, 'space-a', '99', undefined, '  联通  ');
    expect(clamped).toEqual({
      page: 2,
      pageSize: 10,
      total: 12,
      items: [
        {
          id: 'tpl-11',
          name: '北京联通培训',
          visibility: 'platform',
          createdAt,
          status: 'published',
          description: '按12月10日回收前生效拓扑恢复',
          createdBy: 'admin',
          owned: true,
          revision: 3,
        },
      ],
    });

    const where = prisma.rangeTemplate.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      cloudWorkspaceId: 'space-a',
      AND: [
        {
          OR: [
            { visibility: 'platform', currentPublishedVersionId: { not: null } },
            { ownerUserId: 'admin-1' },
          ],
        },
        {
          OR: [
            { name: { contains: '联通', mode: 'insensitive' } },
            { name: '', slug: { contains: '联通', mode: 'insensitive' } },
            { description: { contains: '联通', mode: 'insensitive' } },
          ],
        },
      ],
    });
    expect(prisma.rangeTemplate.findMany.mock.calls[0][0]).toMatchObject({
      take: 10,
      skip: 10,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });

  it('returns empty page 1 when template search matches nothing and rejects invalid page params', async () => {
    const { service, prisma, session } = makeFixture({ manager: true });
    prisma.rangeTemplate.count.mockResolvedValueOnce(0);
    prisma.rangeTemplate.findMany.mockResolvedValueOnce([]);

    const empty = await service.getTemplatePage(session, 'space-a', '3', '10', 'nonexistent');
    expect(empty).toEqual({ items: [], total: 0, page: 1, pageSize: 10 });
    expect(prisma.rangeTemplate.findMany.mock.calls[0][0].skip).toBeUndefined();

    await expect(service.getTemplatePage(session, 'space-a', '0')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getTemplatePage(session, 'space-a', 'abc')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getTemplatePage(session, 'space-a', '1', '0')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getTemplatePage(session, 'space-a', '1', '51')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('paginates and searches images independently while resolving creators and importing flags', async () => {
    const { service, prisma, session } = makeFixture({ manager: true });
    const createdAt = new Date('2026-12-11T17:45:00Z');
    prisma.platformImageAsset.count.mockResolvedValueOnce(15);
    prisma.platformImageAsset.findMany.mockResolvedValueOnce([
      {
        id: 'img-1',
        imageId: 'm-soc-1',
        displayName: '北京联通培训-SOC',
        visibility: 'platform',
        enabled: true,
        createdAt,
        creatorUserId: 'author-1',
        ownerUserId: 'author-1',
        description: '由北京联通培训运行实例导出',
        sourceSnapshot: { isAvailable: true, status: 'Available' },
      },
    ]);
    prisma.imageImportJob.findMany.mockResolvedValueOnce([{ platformImageAssetId: 'img-1', imageId: 'm-soc-1' }]);

    const page = await service.getImagePage(session, 'space-a', '2', '10', '  soc ');
    expect(page).toEqual({
      page: 2,
      pageSize: 10,
      total: 15,
      items: [
        {
          id: 'img-1',
          name: '北京联通培训-SOC',
          visibility: 'platform',
          enabled: true,
          createdAt,
          description: '由北京联通培训运行实例导出',
          createdBy: 'author',
          owned: false,
          sourceSnapshotAvailable: true,
          importing: true,
        },
      ],
    });

    const where = prisma.platformImageAsset.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      cloudWorkspaceId: 'space-a',
      provider: 'alibaba_cloud',
      regionId: 'cn-hangzhou',
      AND: [
        {
          OR: [
            { ownerUserId: 'admin-1' },
            { visibility: 'platform' },
          ],
        },
        {
          OR: [
            { displayName: { contains: 'soc', mode: 'insensitive' } },
            { description: { contains: 'soc', mode: 'insensitive' } },
          ],
        },
      ],
    });
    expect(prisma.platformImageAsset.findMany.mock.calls[0][0]).toMatchObject({ take: 10, skip: 10 });
  });

  it('returns image_catalog_unconfigured error payload when workspace has no ready image context', async () => {
    const { service, session } = makeFixture({ manager: true, activeContextId: null });
    const res = await service.getImagePage(session, 'space-a', '1', '10', 'ubuntu');
    expect(res).toEqual({
      items: [],
      total: null,
      page: 1,
      pageSize: 10,
      error: { code: 'image_catalog_unconfigured', message: '请检查当前云账号的镜像配置。' },
    });
  });

  it('enforces RBAC permissions, non-manager creator-only scope, and workspace conflict guards', async () => {
    const nonManager = makeFixture({
      manager: false,
      permissions: ['module.workbench.access', 'module.range.access', 'range.template.read', 'range.template.private.read'],
    });
    nonManager.prisma.rangeTemplate.count.mockResolvedValueOnce(1);
    nonManager.prisma.rangeTemplate.findMany.mockResolvedValueOnce([
      {
        id: 'tpl-own',
        name: '我的拓扑',
        slug: 'mine',
        description: '个人简介',
        createdBy: 'author',
        creatorUserId: 'author-1',
        ownerUserId: 'author-1',
        visibility: 'private',
        createdAt: new Date('2026-12-10T00:00:00Z'),
        revision: 1,
        currentPublishedVersionId: null,
      },
    ]);

    const own = await nonManager.service.getTemplatePage(nonManager.session, 'space-a', '1', '10', '拓扑');
    expect(own.items).toEqual([
      {
        id: 'tpl-own',
        name: '我的拓扑',
        visibility: 'private',
        createdAt: new Date('2026-12-10T00:00:00Z'),
        status: 'private',
      },
    ]);
    expect(nonManager.prisma.rangeTemplate.findMany.mock.calls[0][0].where.AND[0]).toEqual({
      OR: [{ creatorUserId: 'author-1' }, { creatorUserId: null, ownerUserId: 'author-1' }],
    });

    // Missing range.image.read -> 403
    await expect(nonManager.service.getImagePage(nonManager.session, 'space-a')).rejects.toBeInstanceOf(ForbiddenException);
    // Foreign workspace -> 403 for non-manager
    await expect(nonManager.service.getTemplatePage(nonManager.session, 'space-b')).rejects.toBeInstanceOf(ForbiddenException);

    // Manager workspace conflict -> 409
    const managerFixture = makeFixture({ manager: true, selectedCloudWorkspaceId: 'space-b' });
    await expect(managerFixture.service.getTemplatePage(managerFixture.session, 'space-a')).rejects.toBeInstanceOf(ConflictException);
    await expect(managerFixture.service.getImagePage(managerFixture.session, 'space-a')).rejects.toBeInstanceOf(ConflictException);
  });

  it('keeps GET /admin/workbench/home backward compatible with default params and supports includeMaterials=false', async () => {
    const { service, prisma, session } = makeFixture({ manager: true });
    prisma.rangeTemplate.count.mockResolvedValueOnce(0);
    prisma.rangeTemplate.findMany.mockResolvedValueOnce([]);
    prisma.platformImageAsset.count.mockResolvedValueOnce(0);
    prisma.platformImageAsset.findMany.mockResolvedValueOnce([]);

    const full = await service.get(session, 'space-a');
    expect(full.templates).toEqual({ items: [], total: 0 });
    expect(full.images).toEqual({ items: [], total: 0 });
    expect(prisma.rangeTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));
    expect(prisma.platformImageAsset.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 10 }));

    prisma.rangeTemplate.findMany.mockClear();
    prisma.platformImageAsset.findMany.mockClear();

    const slim = await service.get(session, 'space-a', 'running', false, false);
    expect(slim.templates).toBeNull();
    expect(slim.images).toBeNull();
    expect(slim.capabilities.personalTemplates).toBe(true);
    expect(slim.capabilities.personalImages).toBe(true);
    expect(prisma.rangeTemplate.findMany).not.toHaveBeenCalled();
    expect(prisma.platformImageAsset.findMany).not.toHaveBeenCalled();
  });
});
