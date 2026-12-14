import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { attachCreatedByUsernames, loadCreatorDisplay, matchesCreatorFilter } from '../src/admin/creator-display';
import { BillingLifecycleService } from '../src/admin/billing-lifecycle.service';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

describe('resource creator display', () => {
  it('prioritizes creatorUserId and falls back cleanly to ownerUserId, legacy createdBy, then 未记录', async () => {
    const directory = new Map([
      ['creator', '创建者'],
      ['admin', 'admin'],
      ['owner-user', '归属用户'],
    ]);
    const listCreatorUsernames = jest.fn(async (ids: string[]) =>
      ids.flatMap(id => (directory.has(id) ? [{ id, username: directory.get(id)! }] : [])),
    );
    const rows = [
      { createdBy: 'admin', creatorUserId: 'creator', ownerUserId: 'owner-user' },
      { creatorUserId: 'creator', ownerUserId: null },
      { creatorUserId: 'missing-id', ownerUserId: 'owner-user', createdBy: 'legacy-name' },
      { createdBy: 'legacy-name', creatorUserId: null, ownerUserId: 'admin' },
      { createdBy: ' old-user ', creatorUserId: null, ownerUserId: null },
      { createdBy: 'legacy-only', creatorUserId: 'missing-id', ownerUserId: 'missing-owner' },
      { createdBy: '   ', creatorUserId: null, ownerUserId: null },
      { createdBy: '未记录', creatorUserId: null, ownerUserId: null },
      { creatorUserId: null, ownerUserId: null },
    ];

    const result = await attachCreatedByUsernames({ listCreatorUsernames }, rows);

    expect(result.map(r => r.createdBy)).toEqual([
      '创建者',
      '创建者',
      '归属用户',
      'admin',
      'old-user',
      'legacy-only',
      '未记录',
      '未记录',
      '未记录',
    ]);
    expect(result.map(r => r.ownerUserId)).toEqual(rows.map(r => r.ownerUserId));
    expect(listCreatorUsernames.mock.calls).toEqual([
      [['creator', 'owner-user', 'missing-id', 'admin', 'missing-owner']],
    ]);
    expect(rows[0].createdBy).toBe('admin');
  });

  it('skips directory query when no creatorUserId or ownerUserId exists', async () => {
    const listCreatorUsernames = jest.fn(async () => []);
    const withCreator = await loadCreatorDisplay({ listCreatorUsernames }, [
      { createdBy: 'admin', creatorUserId: null, ownerUserId: null },
      { createdBy: null, creatorUserId: null, ownerUserId: null },
    ]);

    expect(listCreatorUsernames).not.toHaveBeenCalled();
    expect(withCreator({ createdBy: 'admin', creatorUserId: null, ownerUserId: null }).createdBy).toBe('admin');
    expect(withCreator({ createdBy: null, creatorUserId: null, ownerUserId: null }).createdBy).toBe('未记录');
  });

  it('matches creator filter using creatorUserId first and ownerUserId only for legacy records without creatorUserId', () => {
    expect(matchesCreatorFilter({ creatorUserId: 'alice', ownerUserId: 'bob' }, 'alice')).toBe(true);
    expect(matchesCreatorFilter({ creatorUserId: 'alice', ownerUserId: 'bob' }, 'bob')).toBe(false);
    expect(matchesCreatorFilter({ creatorUserId: null, ownerUserId: 'admin' }, 'admin')).toBe(true);
    expect(matchesCreatorFilter({ creatorUserId: null, ownerUserId: 'bob' }, 'admin')).toBe(false);
    expect(matchesCreatorFilter({ creatorUserId: null, ownerUserId: null }, 'admin')).toBe(false);
    expect(matchesCreatorFilter({ creatorUserId: null, ownerUserId: null }, undefined)).toBe(true);
  });

  it('queries PrismaAdminRepository with workspace-safe platform manager visibility and legacy creator fallback filters', async () => {
    const findManyUsers = jest.fn(async () => [
      { id: 'admin', username: 'admin' },
      { id: 'ws-user', username: 'alice' },
    ]);
    const findManyTemplates = jest.fn(async () => []);
    const findManyImages = jest.fn(async () => []);
    const repository = new PrismaAdminRepository({
      platformUser: { findMany: findManyUsers },
      rangeTemplate: { findMany: findManyTemplates },
      platformImageAsset: { findMany: findManyImages },
    } as never);

    await runInCloudWorkspace({ cloudWorkspaceId: 'ws-1', provider: 'alibaba_cloud', accountUid: '100001' }, async () => {
      const users = await repository.listCreatorUsernames(['admin', 'ws-user', 'other-ws-user']);
      expect(users).toEqual([
        { id: 'admin', username: 'admin' },
        { id: 'ws-user', username: 'alice' },
      ]);
      expect(findManyUsers).toHaveBeenCalledWith({
        where: {
          OR: [{ cloudWorkspaceId: 'ws-1' }, { isPlatformManager: true, cloudWorkspaceId: null }],
          id: { in: ['admin', 'ws-user', 'other-ws-user'] },
        },
        select: { id: true, username: true },
      });

      await repository.listRangeTemplateDirectory({ creatorUserId: 'admin', published: true, ownerUserId: 'admin' });
      expect(findManyTemplates).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          id: undefined,
          AND: [
            { OR: [{ creatorUserId: 'admin' }, { creatorUserId: null, ownerUserId: 'admin' }] },
            { OR: [{ visibility: 'platform', currentPublishedVersionId: { not: null } }, { ownerUserId: 'admin' }] },
          ],
        },
      }));

      await repository.listPlatformImageAssets({ creatorUserId: 'admin', ownerUserId: 'admin' });
      expect(findManyImages).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ creatorUserId: 'admin' }, { creatorUserId: null, ownerUserId: 'admin' }],
          ownerUserId: 'admin',
        }),
      }));
    });
  });

  it('resolves platform manager usernames consistently in BillingLifecycleService without widening listPlatformUsers', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'mgr-root-id',
      username: 'platform-admin',
      loginUsername: 'platform-admin',
      passwordHash: 'fixture',
      role: 'admin',
      isPlatformManager: true,
    });
    const workspace = { cloudWorkspaceId: 'ws-bill', provider: 'alibaba_cloud' as const, accountUid: '100001', actorUserId: 'mgr-root-id', isPlatformManager: true };
    const instance = await runInCloudWorkspace(workspace, () => repository.createRangeInstance({
      name: '兴业培训',
      ownerUserId: 'mgr-root-id',
      creatorUserId: null,
      createdBy: 'admin',
      status: 'running',
      cloudProvider: 'alibaba_cloud',
    }));
    const reconciliation = {
      tasks: jest.fn(async () => []),
      taskSummaries: jest.fn(async () => []),
      settings: jest.fn(async () => ({ mode: 'v2' })),
      units: jest.fn(async () => []),
    };
    const billing = new BillingLifecycleService(repository, reconciliation as never);

    const result = await runInCloudWorkspace(workspace, () => billing.load({ startAt: '2026-01-01', endAt: '2026-12-31' }));
    const entry = result.entries.find(row => row.instanceId === instance.id);

    expect(entry).toMatchObject({ ownerUserId: 'mgr-root-id', ownerUsername: 'platform-admin' });
  });
});
