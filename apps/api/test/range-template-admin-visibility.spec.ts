import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import type { SessionUserProfile } from '../src/admin/admin-user-auth';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const workspaceA = { cloudWorkspaceId: 'workspace-a', provider: 'alibaba_cloud' as const, accountUid: 'account-a' };
const workspaceB = { cloudWorkspaceId: 'workspace-b', provider: 'tencent_cloud' as const, accountUid: 'account-b' };
const admin = { id: 'admin', role: 'admin' as const };
const owner = { id: 'owner', role: 'user' as const };

it.each<{ mode: 'enforce' | 'off' | 'shadow' | undefined; permissions: SessionUserProfile['permissions']; canManage: boolean }>([
  { mode: 'enforce', permissions: ['range.template.read'], canManage: false },
  { mode: 'enforce', permissions: ['range.template.read', 'range.template.write'], canManage: true },
  { mode: 'off', permissions: [], canManage: true },
  { mode: 'shadow', permissions: [], canManage: true },
  { mode: undefined, permissions: undefined, canManage: true },
])('keeps owner list and detail management metadata consistent in $mode with $permissions', async ({ mode, permissions, canManage }) => {
  const environment = jest.replaceProperty(process, 'env', { ...process.env, PLATFORM_RBAC_MODE: mode ?? 'off' });
  try {
    const repository = createMemoryAdminRepository();
    const template = await repository.createRangeTemplate({
      name: 'Published owner topology', slug: 'published-owner', version: 'v1', createdBy: owner.id,
      ownerUserId: owner.id, modulePathOrRef: 'fixture-module',
      topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: { hostKey: '', protocols: [] } },
    });
    await repository.publishRangeTemplateToPlatform(template.id, template.revision);
    const service = new RangeTemplatesService(repository);
    const currentUser = { ...owner, rbacMode: mode === 'enforce' ? 'enforce' as const : undefined, permissions };

    await expect(service.list(currentUser, 'platform')).resolves.toEqual([
      expect.objectContaining({ id: template.id, ownerUserId: owner.id, canManage }),
    ]);
    await expect(service.getById(template.id, currentUser)).resolves.toMatchObject({ id: template.id, ownerUserId: owner.id, canManage });
  } finally {
    environment.restore();
  }
});

it('lets administrators moderate publications without accessing other users’ private drafts', async () => {
  const repository = createMemoryAdminRepository();
  const input = { name: 'test1-test1', slug: 'private-draft', version: 'v1', createdBy: owner.id,
    ownerUserId: owner.id, visibility: 'private' as const, modulePathOrRef: 'fixture-module',
    topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [], hosts: [], publicEntry: { hostKey: '', protocols: [] } } };
  const own = await runInCloudWorkspace(workspaceA, () => repository.createRangeTemplate({ ...input, slug: 'admin-owned', ownerUserId: admin.id }));
  const draft = await runInCloudWorkspace(workspaceA, () => repository.createRangeTemplate(input));
  const foreign = await runInCloudWorkspace(workspaceB, () => repository.createRangeTemplate(input));
  const service = new RangeTemplatesService(repository);

  await runInCloudWorkspace(workspaceA, async () => {
    await expect(service.list(admin, 'all')).rejects.toBeInstanceOf(BadRequestException);
    expect((await service.list(admin, 'mine')).map(item => item.id)).toEqual([own.id]);
    expect(await service.list(admin, 'platform')).toEqual([]);
    await expect(service.getById(draft.id, admin)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.delete(draft.id, admin)).rejects.toBeInstanceOf(ForbiddenException);
    const published = await repository.publishRangeTemplateToPlatform(draft.id, draft.revision);
    expect(await service.list(admin, 'platform')).toEqual([expect.objectContaining({ id: draft.id, canManage: false })]);
    await expect(service.getById(draft.id, admin)).resolves.toMatchObject({ id: draft.id, canManage: false });
    await expect(service.updateMetadata(draft.id, { name: 'changed', expectedRevision: published.revision }, admin))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.returnToPrivate(draft.id, published.revision, admin)).resolves.toMatchObject({ id: draft.id, visibility: 'private' });
    await expect(service.getById(draft.id, admin)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.getById(foreign.id, admin)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.list(owner, 'all')).rejects.toBeInstanceOf(BadRequestException);
    expect((await service.list(owner, 'mine')).map(item => item.id)).toEqual([draft.id]);
    await expect(service.getById(own.id, owner)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
