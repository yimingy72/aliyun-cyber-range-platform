import { PackedImagesService } from '../src/admin/packed-images.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { PrismaAdminRepository } from '../src/database/prisma-admin.repository';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const snapshot = { id: 'snapshot', provider: 'alibaba_cloud', accountUid: 'account', accountScopeKey: 'account',
  regionId: 'cn-hangzhou', scope: 'custom', imageId: 'm-created', cloudWorkspaceId: 'legacy-unbound', isAvailable: false };

describe('R0.5 immutable resource creator provenance', () => {
  it.each([true, false])('writes image creator only on first collection (preserveExisting=%s)', async preserveExisting => {
    const upsert = jest.fn(async ({ create }: { create: any; update: any }) => ({ ...create, id: 'asset', tags: [] }));
    const repository = new PrismaAdminRepository({ cloudImageSnapshot: { findUniqueOrThrow: async () => snapshot },
      platformImageAsset: { upsert } } as never);
    await repository.collectPlatformImageAsset({ snapshotId: snapshot.id, displayName: 'Created',
      creatorUserId: 'initiator', ownerUserId: 'resource-owner', preserveExisting });
    const { create, update } = upsert.mock.calls[0][0];
    expect(create).toMatchObject({ creatorUserId: 'initiator', ownerUserId: 'resource-owner' });
    expect(update).not.toHaveProperty('creatorUserId');
  });

  it('keeps an unproven creator unknown even when legacy owner and createdBy are present', async () => {
    const create = jest.fn(async ({ data }: { data: any }) => ({ id: 'range', ...data }));
    const repository = new PrismaAdminRepository({ rangeInstance: { create } } as never);
    await repository.createRangeInstance({ name: 'Legacy input', ownerUserId: 'owner', createdBy: 'admin' });
    expect(create.mock.calls[0][0].data).toMatchObject({ creatorUserId: null, ownerUserId: 'owner', createdBy: 'admin' });
  });

  it('ignores a spoofed creator on instance updates', async () => {
    const update = jest.fn(async ({ data }: { data: any }) => ({ id: 'range', ...data }));
    const repository = new PrismaAdminRepository({ rangeInstance: { update } } as never);
    await repository.updateRangeInstance('range', { name: 'Renamed', creatorUserId: 'attacker' } as any);
    expect(update.mock.calls[0][0].data).toEqual({ name: 'Renamed' });
  });

  it.each(['actor', undefined])('derives a new instance creator from the authenticated actor %s', async id => {
    const repository = createMemoryAdminRepository();
    const template = await repository.createRangeTemplate({ name: 'Template', slug: 'template', version: '1',
      modulePathOrRef: 'module', topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: { hostKey: '', protocols: [] } } });
    const templates = { resolveTemplateConsumptionVersion: async () => ({ id: template.currentDraftVersionId,
      version: '1', modulePathOrRef: 'module' }) };
    const service = new RangeInstancesService(repository, templates as any, {} as any, {} as any, {} as any);
    const created = await service.create({ name: 'Range', templateId: template.id, creatorUserId: 'spoofed',
      ownerUserId: 'spoofed-owner' }, id ? { id, role: 'user' } : undefined);
    expect((await repository.getRangeInstanceById(created.id))?.creatorUserId).toBe(id ?? null);
  });

  it.each(['pack-initiator', null])('keeps frozen pack creator %s independently of owner and worker', async creatorUserId => {
    const repository = createMemoryAdminRepository();
    await repository.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: 'account', regionId: 'cn-hangzhou',
      scope: 'custom', snapshots: [{ imageId: 'm-created', sourceImageName: 'Packed', isAvailable: false, lastSyncedAt: new Date() }] });
    const [source] = await repository.listImageSnapshots({ imageId: 'm-created' });
    const artifact = await repository.createPackedImageArtifact({ creatorUserId, ownerUserId: 'source-owner',
      cloudAccountContextId: 'context', cloudAccountUid: 'account', regionId: 'cn-hangzhou',
      sourceRangeInstanceId: 'source', sourceHostKey: 'host', sourceInstanceId: 'i-source', sourceDiskIds: [] });
    const saved = await repository.updatePackedImageArtifact(artifact.id, { imageId: source.imageId });
    const service = new PackedImagesService(repository, {} as any);
    const { platformImageAsset } = await service.persistAsset(saved, source.id, repository, false);
    expect(platformImageAsset).toMatchObject({ creatorUserId, ownerUserId: 'source-owner' });
    const recollected = await repository.collectPlatformImageAsset({ snapshotId: source.id, displayName: 'Updated',
      creatorUserId: 'later-admin', ownerUserId: 'source-owner' });
    expect(recollected.creatorUserId).toBe(creatorUserId);
  });
});
