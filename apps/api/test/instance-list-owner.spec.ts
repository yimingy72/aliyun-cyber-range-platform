import { ForbiddenException } from '@nestjs/common';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

it('scopes both current and historical instance lists to the caller until an admin selects all users', async () => {
  const repository = createMemoryAdminRepository();
  const admin = { id: 'admin', username: 'admin', role: 'admin' as const };
  const user = { id: 'user', username: 'user', role: 'user' as const };
  const range = new RangeInstancesService(repository, {} as never, {} as never, {} as never, {} as never);
  const single = new SingleInstancesService(repository, {} as never, {} as never, {} as never, {} as never, {} as never);
  for (const instanceMode of ['single', 'range'] as const) {
    for (const status of ['running', 'destroyed'] as const) {
      for (const owner of [admin, user]) {
        await repository.createRangeInstance({ instanceMode, status, name: `${owner.id}-${instanceMode}-${status}`, ownerUserId: owner.id });
      }
    }
  }
  for (const view of ['active', 'history'] as const) {
    expect((await range.list(admin, view)).map(item => item.ownerUserId)).toEqual([admin.id]);
    expect((await single.list(admin, view)).standaloneInstances.map(item => item.ownerUserId)).toEqual([admin.id]);
    expect((await range.list(admin, view, 'all')).map(item => item.ownerUserId).sort()).toEqual([admin.id, user.id]);
    expect((await single.list(admin, view, 'all')).standaloneInstances.map(item => item.ownerUserId).sort()).toEqual([admin.id, user.id]);
    expect((await range.list(user, view)).map(item => item.ownerUserId)).toEqual([user.id]);
    expect((await single.list(user, view)).standaloneInstances.map(item => item.ownerUserId)).toEqual([user.id]);
    await expect(range.list(user, view, 'all')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(single.list(user, view, 'all')).rejects.toBeInstanceOf(ForbiddenException);
  }
});

it.each([
  ['enforce stale admin', { role: 'admin' as const, rbacMode: 'enforce' as const, isPlatformManager: false }, false],
  ['enforce platform manager', { role: 'admin' as const, rbacMode: 'enforce' as const, isPlatformManager: true }, true],
  ['legacy admin without enforce marker', { role: 'admin' as const, isPlatformManager: false }, true],
])('checks both instance services against the verified owner profile for %s', async (_name, profile, mayAccessOthers) => {
  const repository = createMemoryAdminRepository();
  const actor = { id: 'reader', username: 'reader', ...profile };
  const range = new RangeInstancesService(repository, {} as never, {} as never, {} as never, {} as never);
  const single = new SingleInstancesService(repository, {} as never, {} as never, {} as never, {} as never, {} as never);
  for (const instanceMode of ['single', 'range'] as const) {
    const mine = await repository.createRangeInstance({ instanceMode, status: 'running', name: 'mine', ownerUserId: actor.id });
    const other = await repository.createRangeInstance({ instanceMode, status: 'running', name: 'other', ownerUserId: 'other', creatorUserId: actor.id });
    const service = instanceMode === 'single' ? single : range;
    expect((await service.getById(mine.id, actor)).id).toBe(mine.id);
    const filtered = await service.list(actor, 'active', 'mine', { creator: 'me' });
    const filteredIds = Array.isArray(filtered) ? filtered.map(row => row.id) : filtered.standaloneInstances.map(row => row.id);
    expect(filteredIds.includes(other.id)).toBe(mayAccessOthers);
    if (mayAccessOthers) {
      expect((await service.getById(other.id, actor)).id).toBe(other.id);
      const all = await service.list(actor, 'active', 'all');
      const ids = Array.isArray(all) ? all.map(row => row.id) : all.standaloneInstances.map(row => row.id);
      expect(ids).toContain(other.id);
    } else {
      await expect(service.getById(other.id, actor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.list(actor, 'active', 'all')).rejects.toBeInstanceOf(ForbiddenException);
    }
  }
});
