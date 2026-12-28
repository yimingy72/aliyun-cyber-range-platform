import type { RangeInstanceRecord } from '../src/admin/admin.repository';
import { imageRpc } from '../src/admin/aliyun-image-rpc';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import type { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangesController } from '../src/admin/ranges.controller';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SystemConfigController } from '../src/admin/system-config.controller';
import type { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { OperationControlService } from '../src/operations/operation-control.service';
import { attachmentObject, DEFAULT_LOCAL_ATTACHMENT_ROOT } from '../src/teaching/practical-attachment-store';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';

describe('mcp-access-audit-order', () => {
const actor = { id: 'user-1', username: 'user', role: 'user' as const };

const request = { headers: { 'x-request-id': 'audit-request' }, adminUser: actor,
  authContext: { user: actor, source: 'mcp', oauthClientId: 'fixture-mcp' } } as AuthenticatedPlatformRequest;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setup(kind: 'single' | 'range') {
  const getAccessById = jest.fn();
  const runAction = jest.fn();
  const audit = jest.fn().mockResolvedValue(undefined);
  const service = { getAccessById, runAction };
  const controller = kind === 'single'
    ? new SingleInstancesController(service as never, { audit } as never, {} as never)
    : new RangesController(service as never, { run: runAction } as never, { audit } as never);
  return { audit, getAccessById, runAction,
    access: () => controller.getAccess(request, 'owned-instance'),
    vnc: () => controller instanceof SingleInstancesController
      ? controller.runAction(request, 'owned-instance', 'open-vnc', {})
      : controller.runNodeAction(request, 'owned-instance', 'node-1', 'open-vnc', {}),
  };
}

describe.each(['single', 'range'] as const)('%s credential access auditing', kind => {
  it('records success only after the ownership check and credential read succeed', async () => {
    const fixture = setup(kind);
    const access = deferred<Record<string, unknown>>();
    fixture.getAccessById.mockReturnValue(access.promise);
    const result = fixture.access();
    expect(fixture.audit).not.toHaveBeenCalled();
    access.resolve({ id: 'owned-instance', password: 'fixture-private-value' });
    await expect(result).resolves.toEqual({ id: 'owned-instance', password: 'fixture-private-value' });
    expect(fixture.audit).toHaveBeenCalledTimes(1);
    expect(fixture.audit.mock.calls[0][0]).toMatchObject({ actorUserId: 'user-1', phase: 'succeeded', targetId: 'owned-instance' });
    expect(JSON.stringify(fixture.audit.mock.calls)).not.toContain('fixture-private-value');
  });

  it('does not record successful disclosure for a rejected resource', async () => {
    const fixture = setup(kind);
    fixture.getAccessById.mockRejectedValue(new ForbiddenException('Not owned'));
    await expect(fixture.access()).rejects.toThrow('Not owned');
    expect(fixture.audit).not.toHaveBeenCalled();
  });

  it.each(['access', 'vnc'] as const)('awaits the %s audit before returning sensitive output', async action => {
    const fixture = setup(kind);
    const audit = deferred<void>();
    fixture.audit.mockReturnValue(audit.promise);
    fixture.getAccessById.mockResolvedValue({ id: 'owned-instance' });
    fixture.runAction.mockResolvedValue({ nodeId: 'node-1' });
    let settled = false;
    const result = fixture[action]().then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(fixture.audit).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    audit.resolve();
    await result;
    expect(settled).toBe(true);
  });
});
});

describe('mcp-confirmed-controller', () => {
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
});

describe('unsupported-cloud-execution', () => {
describe('Unsupported cloud execution fences', () => {
  const account = { provider: 'tencent_cloud', accountUid: '100001', cloudAccountContextId: 'tc-context', defaultRegion: 'ap-nanjing', defaultZoneId: 'ap-nanjing-1', accessKeyId: 'synthetic-id', accessKeySecret: 'synthetic-secret', accountUidResolved: true, imageImportBucket: '' };
  let fetch: jest.SpyInstance;
  beforeEach(() => { fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected cloud request')); });
  afterEach(() => jest.restoreAllMocks());

  it('blocks unverified Tencent instances before reading any account credentials', async () => {
    const getAccountContextById = jest.fn();
    const service = new SingleInstanceBatchExecutionService({} as never, { getAccountContextById } as never);
    await expect(service.resolveInstanceAccount({ cloudProvider: 'tencent_cloud' } as RangeInstanceRecord)).rejects.toThrow('完整冻结');
    expect(getAccountContextById).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('blocks an Alibaba instance bound to a Tencent account even when the UID matches', async () => {
    const getAccountContextById = jest.fn().mockResolvedValue(account);
    const service = new SingleInstanceBatchExecutionService({} as never, { getAccountContextById } as never);
    await expect(service.resolveInstanceAccount({ cloudProvider: 'alibaba_cloud', singleInstanceConfig: { cloudAccountContextId: 'tc-context', cloudAccountUid: account.accountUid } } as RangeInstanceRecord)).rejects.toThrow('厂商');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not create or persist a network for an unknown provider', async () => {
    const bootstrapDefaultProfile = jest.fn();
    const getSingleInstanceNetworkProfile = jest.fn();
    const service = new SingleInstanceNetworkService({ getSingleInstanceNetworkProfile } as never, {} as never,
      { bootstrapDefaultProfile } as never, { serialize: async (work: () => unknown) => work() } as never);
    await expect(service.ensureDefaultProfile({ ...account, provider: 'unknown_cloud' } as never)).rejects.toThrow('尚未开放');
    expect(bootstrapDefaultProfile).not.toHaveBeenCalled();
    expect(getSingleInstanceNetworkProfile).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['tencent_cloud', 'unknown_cloud'])('never sends %s image credentials to Alibaba', async (provider) => {
    await expect(imageRpc({ ...account, provider, regionId: account.defaultRegion }, 'CreateImage')).rejects.toThrow('尚未适配');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a missing Tencent physical node without any cloud operation', async () => {
    const getRangeInstanceById = jest.fn().mockResolvedValue({ id: 'tc-range', cloudProvider: 'tencent_cloud', ownerUserId: 'owner' });
    const service = new RangeInstanceNodeActionsService({ getRangeInstanceById } as never, {} as never, {} as never);
    await expect(service.run('tc-range', 'host', 'reboot', {}, { id: 'owner', role: 'user' })).rejects.toThrow('host node not found');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never submits an Alibaba image pack using a verified Tencent account', async () => {
    const createPackedImageArtifact = jest.fn();
    const service = new PackedImagesService({ createPackedImageArtifact, getRangeInstanceById: async () => null } as never, {} as never);
    await expect(service.begin({ cloudAccountContextId: 'tc-context', cloudAccountUid: account.accountUid, regionId: account.defaultRegion, ownerUserId: 'owner', sourceRangeInstanceId: 'range', sourceHostKey: 'host', sourceInstanceId: 'ins-existing' }, { ...account, id: 'tc-context', regionId: account.defaultRegion, zoneId: account.defaultZoneId, status: 'ready' } as never)).rejects.toThrow('源实例缺少冻结');
    expect(createPackedImageArtifact).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
});

describe('workspace-attachment-storage', () => {
describe('teaching files in the bound OSS bucket and local storage', () => {
  const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('TEACHING_ATTACHMENT_')));
  const context = { provider: 'alibaba_cloud', accountUid: '123', accountUidResolved: true, accessKeyId: 'fixture', accessKeySecret: 'fixture', defaultRegion: 'cn-beijing' };
  const bucket = 'fixture-teaching';

  beforeEach(() => {
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env).filter(key => key.startsWith('TEACHING_ATTACHMENT_'))) delete process.env[key];
    Object.assign(process.env, previous);
  });

  it('pins the original bucket and workspace for later reads', async () => {
    process.env.TEACHING_ATTACHMENT_STORAGE='cloud-workspace';
    const row = { id: 'region', imageImportBucket: bucket, cloudWorkspace: { activeCloudAccountContextId: 'another-region' } };
    const db = { cloudAccountContext: { findMany: jest.fn().mockResolvedValue([row]), findFirst: jest.fn().mockResolvedValue(row) } };
    const config = { getAccountContextById: jest.fn().mockResolvedValue(context) };
    const store = new WorkspaceAttachmentStorage(db as never,config as never);
    const storage=await store.forUpload('space');
    const file={ ...attachmentObject(storage,'space','teacher','题目.txt',Buffer.from('fixture')), cloudWorkspaceId:'space' };
    expect(file.objectKey).toContain(`/${createHash('sha256').update('space').digest('hex').slice(0,32)}/123.cn-beijing.${bucket}/`);
    await expect(store.forFile(file)).resolves.toMatchObject({bucket,region:'cn-beijing'});
    const legacy = { ...file, objectKey: file.objectKey.replace(`${bucket}/`, `${bucket}.1735689600000/`) };
    await expect(store.forFile(legacy)).resolves.toMatchObject({bucket,region:'cn-beijing'});
    await expect(store.forFile({...file,cloudWorkspaceId:'other'})).rejects.toThrow();
    expect(db.cloudAccountContext.findFirst).toHaveBeenCalledTimes(2);
  });

  it('supports OpenStack, Tencent, and Aliyun workspaces without requiring Aliyun OSS in local mode', async () => {
    process.env.TEACHING_ATTACHMENT_STORAGE = 'local';
    const db = { cloudAccountContext: { findMany: jest.fn(), findFirst: jest.fn() } };
    const config = { getAccountContextById: jest.fn() };
    const store = new WorkspaceAttachmentStorage(db as never, config as never);

    for (const workspaceId of ['openstack-ws', 'tencent-ws', 'aliyun-no-oss-ws']) {
      const storage = await store.forUpload(workspaceId);
      expect(storage).toEqual({ mode: 'local', environment: 'production', root: DEFAULT_LOCAL_ATTACHMENT_ROOT });
      const attachment = { ...attachmentObject(storage, workspaceId, 'teacher', 'lab.txt', Buffer.from('data')), cloudWorkspaceId: workspaceId };
      const wp = { ...attachmentObject(storage, workspaceId, 'teacher', 'wp.md', Buffer.from('# WP'), 'teacher-wp'), cloudWorkspaceId: workspaceId };
      await expect(store.forFile(attachment)).resolves.toEqual(storage);
      await expect(store.forFile(wp)).resolves.toEqual(storage);
      await expect(store.forFile({ ...attachment, cloudWorkspaceId: 'foreign-ws' })).rejects.toThrow('教学附件不属于当前教学空间');
    }
    await expect(store.forFile({ cloudWorkspaceId: 'openstack-ws', objectKey: '../etc/passwd', size: 1, sha256: 'a'.repeat(64) })).rejects.toThrow();
    expect(db.cloudAccountContext.findMany).not.toHaveBeenCalled();
    expect(db.cloudAccountContext.findFirst).not.toHaveBeenCalled();
  });

  it('preserves static oss mode without cloudAccountContext queries and still isolates workspaces', async () => {
    Object.assign(process.env, {
      TEACHING_ATTACHMENT_STORAGE: 'oss',
      TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
      TEACHING_ATTACHMENT_OSS_BUCKET: bucket,
      TEACHING_ATTACHMENT_OSS_REGION: 'cn-beijing',
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureKey',
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'FixtureSecret',
    });
    const db = { cloudAccountContext: { findMany: jest.fn(), findFirst: jest.fn() } };
    const config = { getAccountContextById: jest.fn() };
    const store = new WorkspaceAttachmentStorage(db as never, config as never);

    const storage = await store.forUpload('ws-oss');
    expect(storage).toMatchObject({ bucket, region: 'cn-beijing' });
    const file = { ...attachmentObject(storage, 'ws-oss', 'teacher', 'guide.txt', Buffer.from('ok')), cloudWorkspaceId: 'ws-oss' };
    await expect(store.forFile(file)).resolves.toMatchObject({ bucket, region: 'cn-beijing' });
    await expect(store.forFile({ ...file, cloudWorkspaceId: 'ws-other' })).rejects.toThrow('教学附件不属于当前教学空间');
    expect(db.cloudAccountContext.findMany).not.toHaveBeenCalled();
  });
});
});
