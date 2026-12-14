import { resourceListFilter } from '../src/admin/resource-list-filter';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { ImageCatalogService } from '../src/admin/image-catalog.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const actor = { id: 'creator', username: 'creator', role: 'user' as const };
const templateInput = { name: 'Template', slug: 'template', version: '1', modulePathOrRef: 'fixture',
  topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: { hostKey: '', protocols: [] } } };

describe('R0.5 original resource list creator context', () => {
  it('rejects arbitrary creator IDs and malformed exact identifiers', () => {
    expect(() => resourceListFilter({ creator: 'another-user' }, actor.id)).toThrow();
    expect(() => resourceListFilter({ creator: 'me' })).toThrow();
    expect(() => resourceListFilter({ id: ['one', 'two'] as never }, actor.id)).toThrow();
    expect(() => resourceListFilter({ id: '' }, actor.id)).toThrow();
    expect(resourceListFilter({ creator: 'me', id: 'known-id' }, actor.id)).toEqual({ creatorUserId: actor.id, id: 'known-id' });
  });

  it('lists creator templates using the same public and own union without granting management', async () => {
    const repo = createMemoryAdminRepository();
    await repo.createPlatformUser({ id: actor.id, username: actor.username, passwordHash: 'fixture', role: 'user' });
    const own = await repo.createRangeTemplate({ ...templateInput, slug: 'own', ownerUserId: actor.id, creatorUserId: actor.id });
    const publicOther = await repo.createRangeTemplate({ ...templateInput, slug: 'public', ownerUserId: 'other', creatorUserId: actor.id });
    await repo.publishRangeTemplateToPlatform(publicOther.id, publicOther.revision);
    await repo.createRangeTemplate({ ...templateInput, slug: 'private-other', ownerUserId: 'other', creatorUserId: actor.id });
    const legacyOwned = await repo.createRangeTemplate({ ...templateInput, slug: 'unknown', ownerUserId: actor.id, createdBy: 'admin' });
    await repo.createRangeTemplate({ ...templateInput, slug: 'owned-not-created', ownerUserId: actor.id, creatorUserId: 'other' });
    const service = new RangeTemplatesService(repo);
    const found = await service.list(actor, 'mine', { creator: 'me' });
    expect(found.map(x => x.id).sort()).toEqual([own.id, publicOther.id, legacyOwned.id].sort());
    expect(found.find(x => x.id === legacyOwned.id)?.createdBy).toBe(actor.username);
    expect(found.find(x => x.id === publicOther.id)?.canManage).toBe(false);
    const publicOnly = await service.list({ ...actor, rbacMode: 'enforce', permissions: ['range.template.read'] }, 'mine', { creator: 'me' });
    expect(publicOnly.map(x => x.id)).toEqual([publicOther.id]);
  });

  it('matches legacy owner-fallback instances for creator=me while keeping explicit other creators excluded and member scope intact', async () => {
    const repo = createMemoryAdminRepository();
    await repo.createPlatformUser({ id: actor.id, username: actor.username, passwordHash: 'fixture', role: 'user' });
    const own = await repo.createRangeInstance({ name: 'Own', ownerUserId: actor.id, creatorUserId: actor.id, status: 'running' });
    const other = await repo.createRangeInstance({ name: 'Created for other', ownerUserId: 'other', creatorUserId: actor.id, status: 'running' });
    const legacy = await repo.createRangeInstance({ name: 'Legacy', ownerUserId: actor.id, createdBy: 'admin', status: 'running' });
    await repo.createRangeInstance({ name: 'Owned not created', ownerUserId: actor.id, creatorUserId: 'other', status: 'running' });
    const service = new RangeInstancesService(repo, {} as never, {} as never, {} as never, {} as never);
    const memberFound = await service.list(actor, 'active', undefined, { creator: 'me' });
    expect(memberFound.map(x => x.id).sort()).toEqual([own.id, legacy.id].sort());
    expect(memberFound.find(x => x.id === legacy.id)?.createdBy).toBe(actor.username);
    expect((await service.list({ ...actor, role: 'admin' }, 'active', 'mine', { creator: 'me' })).map(x => x.id).sort()).toEqual([own.id, other.id, legacy.id].sort());
    await expect(service.list(actor, 'active', 'all', { creator: 'me' })).rejects.toThrow();
    expect(await service.list(actor, 'active', undefined, { id: other.id })).toEqual([]);
  });

  it('focuses a whole eligible batch but removes batch actions from a mixed-creator subset', async () => {
    const repo = createMemoryAdminRepository();
    const batch = await repo.createSingleInstanceBatch({ name: 'Batch', platformImageAssetId: 'asset', imageId: 'image', imageDisplayName: 'Image',
      cpu: 2, memory: 2, systemDiskSize: 40, quantity: 2, createdBy: actor.id, ownerUserId: actor.id, expiresAt: new Date('2030-01-01') });
    const first = await repo.createRangeInstance({ name: 'First', instanceMode: 'single', singleInstanceBatchId: batch.id,
      ownerUserId: actor.id, creatorUserId: actor.id, status: 'running' });
    const second = await repo.createRangeInstance({ name: 'Second', instanceMode: 'single', singleInstanceBatchId: batch.id,
      ownerUserId: actor.id, creatorUserId: actor.id, status: 'running' });
    const service = new SingleInstancesService(repo, {} as never, {} as never, {} as never, {} as never, {} as never);
    const focused = await service.list(actor, 'active', undefined, { creator: 'me', id: first.id });
    expect(focused.batches[0].instances.map(x => x.id).sort()).toEqual([first.id, second.id].sort());
    // Seed an older mixed-provenance batch; creator isn't writable through application updates.
    const mixed = await repo.createSingleInstanceBatch({ name: 'Mixed', platformImageAssetId: 'asset', imageId: 'image', imageDisplayName: 'Image',
      cpu: 2, memory: 2, systemDiskSize: 40, quantity: 2, createdBy: actor.id, ownerUserId: actor.id });
    const target = await repo.createRangeInstance({ name: 'Target', instanceMode: 'single', singleInstanceBatchId: mixed.id, ownerUserId: actor.id, creatorUserId: actor.id, status: 'running' });
    await repo.createRangeInstance({ name: 'Excluded', instanceMode: 'single', singleInstanceBatchId: mixed.id, ownerUserId: actor.id, creatorUserId: 'other', status: 'running' });
    const partial = await service.list(actor, 'active', undefined, { creator: 'me', id: target.id });
    expect(partial.batches).toEqual([]);
    expect(partial.standaloneInstances.map(x => x.id)).toEqual([target.id]);
    const allCreated = await service.list(actor, 'active', undefined, { creator: 'me' });
    expect(allCreated.batches.map(entry => entry.batch.id)).toEqual([batch.id]);
    expect(allCreated.standaloneInstances.map(entry => entry.id)).toEqual([target.id]);
    expect((await service.list(actor)).batches).toHaveLength(2);
  });

  it('removes range batch targets when creator, exact ID or lifecycle view hides a member', async () => {
    const repo = createMemoryAdminRepository();
    const createBatch = async (number: number, otherCreator = actor.id, otherStatus: 'running' | 'destroyed' = 'running', teachingMember = false) => {
      const members = [];
      for (let index = 1; index <= 2; index += 1) {
        const record = await repo.createRangeInstance({ name: `Range batch ${number}-${index}`, instanceMode: 'range', ownerUserId: actor.id,
          creatorUserId: index === 1 ? actor.id : otherCreator, status: index === 1 ? 'running' : otherStatus,
          ...(index === 2 && teachingMember ? { teachingAttemptId: 'attempt', teachingPaperItemId: 'item' } : {}),
        });
        const operation = await repo.createIdempotentOperation({ actorUserId: actor.id, toolName: 'web_range_instance_launch',
          idempotencyKey: `6c305d42-78f1-4f81-bdef-040c31f4450${number}-${index}`, argumentsHash: 'fixture', operationId: `batch-${number}-${index}` });
        await repo.updateIdempotentOperation(operation.id, { status: 'succeeded', result: { id: record.id } });
        members.push(record);
      }
      return members;
    };
    const mixed = await createBatch(1, 'other');
    const exact = await createBatch(2);
    const lifecycle = await createBatch(3, actor.id, 'destroyed');
    const complete = await createBatch(4);
    const sourceMixed = await createBatch(5, actor.id, 'running', true);
    const service = new RangeInstancesService(repo, {} as never, {} as never, {} as never, {} as never);
    const created = await service.list(actor, 'active', undefined, { creator: 'me' });
    expect(created.find(row => row.id === mixed[0].id)?.launchBatch).toBeNull();
    expect(created.some(row => row.id === mixed[1].id)).toBe(false);
    expect(created.find(row => row.id === lifecycle[0].id)?.launchBatch).toBeNull();
    expect(created.find(row => row.id === complete[0].id)?.launchBatch).toMatchObject({ quantity: 2 });
    const focused = await service.list(actor, 'active', undefined, { id: exact[0].id });
    expect(focused).toHaveLength(1);
    expect(focused[0].launchBatch).toBeNull();
    const classSource = await service.list(actor, 'active', undefined, { source: 'class' });
    expect(classSource).toEqual([expect.objectContaining({ id: sourceMixed[1].id, launchBatch: null, source: 'class' })]);
    const privateSource = await service.list(actor, 'active', undefined, { source: 'private' });
    expect(privateSource.find(row => row.id === sourceMixed[0].id)?.launchBatch).toBeNull();
    expect(privateSource.some(row => row.id === sourceMixed[1].id)).toBe(false);
    const original = await service.list(actor);
    expect(original.find(row => row.id === mixed[0].id)?.launchBatch).toMatchObject({ quantity: 2 });
    expect(original.find(row => row.id === lifecycle[0].id)?.launchBatch).toMatchObject({ quantity: 2 });
  });

  it('lists published creator images owned by another user while protecting their private assets and credentials', async () => {
    const repo = createMemoryAdminRepository();
    const image = async (name: string, ownerUserId: string, creatorUserId: string | undefined, visibility: 'platform' | 'private', available = true) => {
      await repo.upsertImageSnapshots({ provider: 'alibaba_cloud', accountUid: 'account', regionId: 'cn-test', scope: 'custom',
        snapshots: [{ imageId: name, sourceImageName: name, isAvailable: available, lastSyncedAt: new Date() }] });
      const [snapshot] = await repo.listImageSnapshots({ imageId: name });
      return repo.collectPlatformImageAsset({ snapshotId: snapshot.id, displayName: name, ownerUserId, creatorUserId, visibility });
    };
    await repo.createPlatformUser({ id: actor.id, username: actor.username, passwordHash: 'fixture', role: 'user' });
    const own = await image('own', actor.id, actor.id, 'private');
    const publicOther = await image('published', 'other', actor.id, 'platform');
    await image('private-other', 'other', actor.id, 'private');
    await image('unavailable', 'other', actor.id, 'platform', false);
    const legacyOwned = await image('unknown', actor.id, undefined, 'private');
    await image('not-created', actor.id, 'other', 'private');
    const config = { getAccountContext: async () => ({ provider: 'alibaba_cloud', accountUid: 'account', defaultRegion: 'cn-test', accountUidResolved: false }) };
    const service = new ImageCatalogService(repo, config as never);
    const found = await service.listPlatformAssets(actor, 'mine', { creator: 'me' });
    expect(found.items.map(x => x.id).sort()).toEqual([own.id, publicOther.id, legacyOwned.id].sort());
    expect(found.items.find(x => x.id === legacyOwned.id)?.createdBy).toBe(actor.username);
    expect(found.items.find(x => x.id === publicOther.id)).toMatchObject({ canManage: false, canChangeVisibility: false });
    expect(found.items.some(x => 'defaultPassword' in x)).toBe(false);
    expect((await service.listPlatformAssets(actor, 'mine', { creator: 'me', id: publicOther.id })).items.map(x => x.id)).toEqual([publicOther.id]);
  });

  it('includes legacy owner-fallback single instances in creator=me while excluding instances created by another user', async () => {
    const repo = createMemoryAdminRepository();
    await repo.createPlatformUser({ id: actor.id, username: actor.username, passwordHash: 'fixture', role: 'user' });
    const legacy = await repo.createRangeInstance({ name: 'Legacy single', instanceMode: 'single', ownerUserId: actor.id, creatorUserId: null, createdBy: 'admin', status: 'running' });
    await repo.createRangeInstance({ name: 'Other creator single', instanceMode: 'single', ownerUserId: actor.id, creatorUserId: 'other', status: 'running' });
    const service = new SingleInstancesService(repo, {} as never, {} as never, {} as never, {} as never, {} as never);
    const result = await service.list(actor, 'active', undefined, { creator: 'me' });
    expect(result.standaloneInstances.map(row => ({ id: row.id, createdBy: row.createdBy }))).toEqual([
      { id: legacy.id, createdBy: actor.username },
    ]);
  });
});
