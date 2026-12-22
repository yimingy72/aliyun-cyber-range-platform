import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { RangesController } from '../src/admin/ranges.controller';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { OperationControlService } from '../src/operations/operation-control.service';

const owner = { id: 'owner', role: 'user' } as any;

describe('runtime draft discard CAS', () => {
  it('requires an explicit positive version for MCP and keeps legacy web requests compatible', () => {
    const discardDraft = jest.fn();
    const controller = new RangesController({ discardDraft } as any, {} as any, {} as any);
    const mcp = { adminUser: owner, authContext: { source: 'mcp' } } as any;
    for (const version of [undefined, '0', '-1', '1.1', '1junk', '9007199254740992']) {
      expect(() => controller.discardDraft(mcp, 'range', version)).toThrow();
    }
    expect(discardDraft).not.toHaveBeenCalled();
    controller.discardDraft(mcp, 'range', '7');
    expect(discardDraft).toHaveBeenLastCalledWith('range', owner, 7);
    controller.discardDraft({ ...mcp, authContext: { source: 'web' } }, 'range');
    expect(discardDraft).toHaveBeenLastCalledWith('range', owner, undefined);
  });

  it('refuses stale caller revisions and other owners before clearing a newer draft', async () => {
    const repository = { getRangeInstanceById: jest.fn(async () => ({ id: 'range', instanceMode: 'range', ownerUserId: owner.id, status: 'running', draftRevision: 8 })), discardRangeInstanceDraft: jest.fn() };
    const service = new RangeInstancesService(repository as any, {} as any, {} as any, {} as any, {} as any);
    await expect(service.discardDraft('range', owner, 7)).rejects.toMatchObject({ status: 409 });
    await expect(service.discardDraft('range', { id: 'other', role: 'user' } as any, 8)).rejects.toMatchObject({ status: 403 });
    expect(repository.discardRangeInstanceDraft).not.toHaveBeenCalled();
  });

  it('uses the explicit version for atomic clearing and does not continue after a concurrent update', async () => {
    const repository = { getRangeInstanceById: jest.fn(async () => ({ id: 'range', instanceMode: 'range', ownerUserId: owner.id, status: 'running', draftRevision: 8 })), discardRangeInstanceDraft: jest.fn(async () => null) };
    const service = new RangeInstancesService(repository as any, {} as any, {} as any, {} as any, {} as any);
    await expect(service.discardDraft('range', owner, 8)).rejects.toMatchObject({ status: 409 });
    expect(repository.discardRangeInstanceDraft).toHaveBeenCalledWith('range', 8);
  });

  it('projects only the DNAT IP into range lists without exposing credentials or access commands', async () => {
    const instance = { id: 'range', name: 'range', instanceMode: 'range', ownerUserId: 'owner', createdBy: 'owner', status: 'running', templateId: 'template', createdAt: new Date(), lastJobId: 'job', accessEntry: { publicIp: ' 39.1.2.3 ', privateIp: '10.0.0.10', ssh: 'private-command' }, runtimeCredentials: { host: { password: 'private-password' } } };
    const repository: any = { listRangeLaunchReceipts: jest.fn().mockResolvedValue([]), listRangeDirectory: jest.fn(async (ownerId?: string) => !ownerId || ownerId === instance.ownerUserId ? [instance] : []), listRangeTemplateNames: jest.fn().mockResolvedValue([]), listCreatorUsernames: jest.fn().mockResolvedValue([]), getProvisionJobById: jest.fn(), listProvisionJobStepLogs: jest.fn() };
    const service: any = new RangeInstancesService(repository, {} as any, {} as any, {} as any, {} as any);
    const result = await service.list({ id: 'owner', role: 'user' });
    expect(result[0].dnatPublicIp).toBe('39.1.2.3');
    expect(JSON.stringify(result)).not.toMatch(/private-password|private-command|10\.0\.0\.10|runtimeCredentials|accessEntry/);
    expect(await service.list({ id: 'another-owner', role: 'user' })).toEqual([]);
  });

  it('accepts only portable copy metadata and requires a stable idempotency key at the HTTP boundary', async () => {
    const save = jest.fn().mockResolvedValue({ id: 'copy', templateId: 'copy', visibility: 'private' });
    const mod = await Test.createTestingModule({
      controllers: [RangesController],
      providers: [
        { provide: RangeInstancesService, useValue: { saveAsNewTemplate: save } },
        { provide: RangeInstanceNodeActionsService, useValue: {} },
        { provide: OperationControlService, useValue: {} },
      ],
    }).overrideGuard(AdminAuthGuard).useValue({ canActivate: (ctx: any) => { const req = ctx.switchToHttp().getRequest(); req.adminUser = owner; req.authContext = { user: owner, source: 'web' }; return true; } }).compile();
    const app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
    try {
      const payload = { name: ' Copy ', expectedDraftRevision: 3 };
      await request(app.getHttpServer()).post('/admin/ranges/range/templates').send(payload).expect(400);
      for (const extra of [{ topologyGraph: {} }, { visibility: 'platform' }, { defaultPassword: 'secret' }]) {
        await request(app.getHttpServer()).post('/admin/ranges/range/templates').set('x-idempotency-key', 'copy').send({ ...payload, ...extra }).expect(400);
      }
      await request(app.getHttpServer()).post('/admin/ranges/range/templates').set('x-idempotency-key', 'copy').send(payload).expect(201);
      expect(save).toHaveBeenCalledWith('range', expect.objectContaining({ name: 'Copy', expectedDraftRevision: 3 }), owner, 'copy');
    } finally {
      await app.close();
    }
  });
});
