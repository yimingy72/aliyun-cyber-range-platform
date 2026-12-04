import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { ConflictException } from '@nestjs/common';

import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { RangesController } from '../src/admin/ranges.controller';
import type { RangeInstancesService } from '../src/admin/range-instances.service';
import type { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { SystemConfigController } from '../src/admin/system-config.controller';
import type { SystemConfigService } from '../src/admin/system-config.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
const workspace = { cloudWorkspaceId: 'mcp-fixture-space', provider: 'alibaba_cloud' as const, accountUid: '100001' };

describe('MCP controller confirmation cycles', () => {
  const user = { id: 'user-1', username: 'alice', role: 'admin' as const, cloudWorkspaceId: workspace.cloudWorkspaceId, isPlatformManager: false, selectedCloudWorkspaceId: null };
  const manager = { id: 'manager', username: 'manager', role: 'admin' as const, cloudWorkspaceId: null, isPlatformManager: true, selectedCloudWorkspaceId: workspace.cloudWorkspaceId };
  const request: AuthenticatedPlatformRequest = {
    headers: {}, adminUser: user,
    authContext: { user, source: 'mcp', oauthClientId: 'mcp-gateway' },
  };

  async function confirm(action: (request: AuthenticatedPlatformRequest) => Promise<unknown>, actingRequest: AuthenticatedPlatformRequest = request) {
    let confirmationId: string | undefined;
    try {
      await action(actingRequest);
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      confirmationId = ((error as ConflictException).getResponse() as { confirmationId: string }).confirmationId;
    }
    expect(confirmationId).toEqual(expect.any(String));
    return action({ ...actingRequest, headers: { 'x-confirmation-id': confirmationId } });
  }

  it('binds delegated immediate power to the confirmed instance version and denies a replay after revocation', async () => runInCloudWorkspace(workspace, async () => {
    const delegated = jest.fn().mockResolvedValue(true);
    const submit = jest.fn().mockResolvedValue({ status: 'pending', jobId: 'original-job' });
    const controller = new SingleInstancesController({ mcpUsesDelegation: delegated, workspacePower: submit,
      prepareWorkspacePowerConfirmation: async () => ({ targetId: 'one', targetSnapshot: { mode: 'workspace', targetId: 'one', action: 'resume', expectedVersion: 'v1', requestId: 'one-request' }, summary: {} }),
    } as never, new OperationControlService(createMemoryAdminRepository()), {} as never, { validateTarget: () => ({ kind: 'single', id: 'one' }) } as never);
    const req = { ...request, headers: { 'x-idempotency-key': 'stable' } };
    const send = (current: AuthenticatedPlatformRequest) => controller.immediatePower(current, 'one', { action: 'resume' });
    await expect(confirm(send, req)).resolves.toMatchObject({ jobId: 'original-job' });
    await send(req);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][2]).toEqual({ action: 'resume', expectedVersion: 'v1', requestId: 'one-request' });
    delegated.mockRejectedValueOnce(new Error('撤权'));
    await expect(send(req)).rejects.toThrow('撤权');
  }));

  it('submits two separate reboots of the same node through separate confirmations', async () => runInCloudWorkspace(workspace, async () => {
    const run = jest.fn().mockResolvedValue({ status: 'submitted' });
    const controller = new RangesController(
      { prepareActionConfirmation: async () => ({ targetId: 'range-1', targetSnapshot: null, summary: {} }) } as unknown as RangeInstancesService,
      { run } as unknown as RangeInstanceNodeActionsService,
      new OperationControlService(createMemoryAdminRepository()),
    );
    const action = (current: AuthenticatedPlatformRequest) => controller.runNodeAction(current, 'range-1', 'ecs-1', 'reboot', {});
    await confirm(action);
    await confirm(action);
    expect(run).toHaveBeenCalledTimes(2);
  }));

  it('allows a later cloud configuration update with new arguments and its own confirmation', async () => runInCloudWorkspace(workspace, async () => {
    const updateSnapshot = jest.fn().mockResolvedValue({ accessKeyId: 'test-key', accessKeySecret: 'test-secret' });
    const controller = new SystemConfigController(
      { updateSnapshot } as unknown as SystemConfigService,
      new OperationControlService(createMemoryAdminRepository()),
    );
    const managerRequest = { ...request, adminUser: manager, authContext: { ...request.authContext, user: manager } };
    await confirm((current) => controller.updateSnapshot(current, { defaultRegion: 'cn-hangzhou' }), managerRequest);
    await confirm((current) => controller.updateSnapshot(current, { defaultRegion: 'cn-shanghai' }), managerRequest);
    expect(updateSnapshot).toHaveBeenCalledTimes(2);
    expect(updateSnapshot).toHaveBeenLastCalledWith({ defaultRegion: 'cn-shanghai' });
  }));
});
