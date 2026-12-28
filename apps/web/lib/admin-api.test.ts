import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAdminSession, writeAdminSession } from './admin-auth-storage';
import { setCloudWorkspaceSelection, workspaceStorageKey } from './cloud-workspace-selection';
import {
  AdminApiError,
  completeImageImport,
  deleteCloudAccount,
  deleteCustomImageSnapshot,
  fetchCloudWorkspaces,
  fetchOpenStackFlavors,
  fetchPlatformImages,
  fetchWorkspaceOpenStackFlavors,
  isPackedImageSubmissionUnconfirmed,
  issueOpenStackContainerExecToken,
  issueOpenStackContainerProxySession,
  launchRangeInstance,
  launchSingleInstances,
  packedImageTaskIdFromError,
  previewRangeInstanceNodeReset,
  resetRangeInstanceNode,
  saveCloudAccount,
  switchCloudWorkspace,
  type RangeNodeResetOperation,
} from './admin-api';
import type { RangeNodeResetPreview } from './admin-types';

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearAdminSession();
});

describe('workspace-scoped Web API, idempotency, and confirmation transport', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearAdminSession();
    writeAdminSession({ token: 'token', profile: { id: 'root', username: 'admin', role: 'admin' } });
    setCloudWorkspaceSelection('root', 'ali');
  });

  it('uses selected workspace on business calls, leaves discovery unscoped, and freezes explicit import scope', async () => {
    const request = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ items: [] })));
    vi.stubGlobal('fetch', request);

    await fetchPlatformImages('https://fixture.invalid', 'token', 'platform');
    expect(request.mock.calls[0]![1].headers['x-cloud-workspace-id']).toBe('ali');

    await fetchCloudWorkspaces('https://fixture.invalid', 'token');
    expect(request.mock.calls[1]![1].headers['x-cloud-workspace-id']).toBeUndefined();

    setCloudWorkspaceSelection('root', 'tencent');
    await completeImageImport('https://fixture.invalid', 'token', 'old-job', 'ali');
    expect(request.mock.calls[2]![1].headers['x-cloud-workspace-id']).toBe('ali');
  });

  it('namespaces local drafts by identity+workspace and encodes explicit account deletion without shifting scope', async () => {
    const first = workspaceStorageKey('template-editor:new-template');
    setCloudWorkspaceSelection('root', 'tencent');
    const second = workspaceStorageKey('template-editor:new-template');
    expect(first).not.toBe(second);
    expect(second).toContain('root:tencent');

    const request = vi.fn().mockImplementation(async () => new Response('{}'));
    vi.stubGlobal('fetch', request);
    await saveCloudAccount('https://fixture.invalid', 'token', {
      provider: 'alibaba_cloud', cloudWorkspaceId: 'ali', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h',
      accessKeyId: 'fixture-id', accessKeySecret: 'fixture-secret',
    });
    expect(JSON.parse(request.mock.calls[0]![1].body).cloudWorkspaceId).toBe('ali');
    await switchCloudWorkspace('https://fixture.invalid', 'token', 'ali');
    expect(request.mock.calls[1]![0]).toBe('https://fixture.invalid/admin/cloud-workspaces/ali/switch');

    await deleteCloudAccount('https://fixture.invalid', 'token', 'other/account');
    expect(request.mock.calls[2]![0]).toBe('https://fixture.invalid/admin/cloud-workspaces/other%2Faccount');
    expect(request.mock.calls[2]![1].method).toBe('DELETE');
    expect(request.mock.calls[2]![1].headers['x-cloud-workspace-id']).toBe('tencent');
  });

  it('passes stable idempotency keys for single-instance and range launches', async () => {
    const request = vi.fn().mockImplementation(async () => new Response('{}'));
    vi.stubGlobal('fetch', request);
    const expiresAt = '2100-01-01T12:00:00.000Z';
    const single = { name: 'batch-once', platformImageAssetId: 'image-1', cpu: 2, memory: 4, quantity: 50, expiresAt };
    await launchSingleInstances('https://fixture.invalid', 'token', single, 'batch-request-key');
    await launchSingleInstances('https://fixture.invalid', 'token', single, 'batch-request-key');
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
    expect(request.mock.calls[0]![1].headers).toMatchObject({ 'x-cloud-workspace-id': 'ali', 'x-idempotency-key': 'batch-request-key' });

    await launchRangeInstance('https://fixture.invalid', 'token', { templateId: 'template-1', name: 'range-once', expiresAt }, 'range-request-key');
    expect(request.mock.calls[2]![1].headers).toMatchObject({ 'x-cloud-workspace-id': 'ali', 'x-idempotency-key': 'range-request-key' });
  });

  it('only permits fresh packed-image submission after structured official rejection', () => {
    const unknown = new AdminApiError(502, 'unknown', { packedImageArtifactId: 'original' });
    const rejected = new AdminApiError(502, 'rejected', { packedImageArtifactId: 'original', submissionRejected: true });
    expect(packedImageTaskIdFromError(unknown)).toBe('original');
    expect(isPackedImageSubmissionUnconfirmed(unknown)).toBe(true);
    expect(isPackedImageSubmissionUnconfirmed(rejected)).toBe(false);
    expect(isPackedImageSubmissionUnconfirmed(new Error('云端明确拒绝'))).toBe(true);
  });

  it('rejects partial/accepted deleteCustomImageSnapshot states and preserves 409 ownership refusals', async () => {
    for (const partial of [{ removed: false, status: 'deleting' }, { removed: true, status: 'deleting' }, { removed: false, status: 'deleted' }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(partial), { status: 200 })));
      await expect(deleteCustomImageSnapshot('http://fixture', 'fixture-token', 'source-1', { deleteOwnedSnapshots: true })).rejects.toThrow('尚未全部确认');
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: '快照被其它镜像共享，拒绝回收。' }), { status: 409 })));
    await expect(deleteCustomImageSnapshot('http://fixture', 'fixture-token', 'source-1', { deleteOwnedSnapshots: true })).rejects.toThrow('快照被其它镜像共享');
  });

  it('enforces node reset confirmation target matching, workspace capture, and non-auto-retry safety', async () => {
    const preview: RangeNodeResetPreview = {
      rangeInstanceId: 'range/1', nodeId: 'host/1', nodeName: '临时节点', instanceId: 'i-temp',
      systemDiskId: 'd-temp', imageId: 'm-image', planDigest: 'a'.repeat(64),
      originalPowerState: 'Running', dataDiskIds: [], regionId: 'cn-beijing', accountUid: '1001',
      hasDns: false, expiresAt: null, destructive: true,
    };
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const challenge = (summary: unknown = { ...preview, systemDiskDataWillBeLost: true, dataDisksReset: false }) =>
      json({ code: 'CONFIRMATION_REQUIRED', confirmationId: 'confirm-1', idempotencyKey: 'reset-1', summary }, 409);

    const previewFetcher = vi.fn(async (_url: string, _init?: RequestInit) => json(preview));
    vi.stubGlobal('fetch', previewFetcher);
    await previewRangeInstanceNodeReset('http://api', 'token', preview.rangeInstanceId, preview.nodeId, 'original-workspace');
    expect(previewFetcher.mock.calls[0]![0]).toBe('http://api/admin/ranges/range%2F1/nodes/host%2F1/reset-preview');

    // Never confirms a challenge for a mismatched disk
    const foreignFetcher = vi.fn(async () => challenge({ ...preview, systemDiskId: 'd-foreign', systemDiskDataWillBeLost: true, dataDisksReset: false }));
    vi.stubGlobal('fetch', foreignFetcher);
    await expect(resetRangeInstanceNode('http://api', 'token', preview, preview.nodeName, 'space', { idempotencyKey: 'reset-1' })).rejects.toThrow('不符');
    expect(foreignFetcher).toHaveBeenCalledTimes(1);

    // Rejects wrong typed node name without calling network
    const blockedFetcher = vi.fn();
    vi.stubGlobal('fetch', blockedFetcher);
    await expect(resetRangeInstanceNode('http://api', 'token', preview, 'wrong', 'space', { idempotencyKey: 'reset-1' })).rejects.toThrow();
    expect(blockedFetcher).not.toHaveBeenCalled();

    // Retains original confirmation on network uncertainty and replays with same key
    const retryFetcher = vi.fn()
      .mockResolvedValueOnce(challenge())
      .mockRejectedValueOnce(new TypeError('network lost'))
      .mockResolvedValueOnce(json({ jobId: 'original-job' }));
    vi.stubGlobal('fetch', retryFetcher);
    const operation: RangeNodeResetOperation = { idempotencyKey: 'reset-1' };
    await expect(resetRangeInstanceNode('http://api', 'token', preview, preview.nodeName, 'space', operation)).rejects.toThrow('network lost');
    expect(operation.confirmationId).toBe('confirm-1');
    await expect(resetRangeInstanceNode('http://api', 'token', preview, preview.nodeName, 'space', operation)).resolves.toMatchObject({ jobId: 'original-job' });
    expect(retryFetcher.mock.calls[2]![1].headers['x-idempotency-key']).toBe('reset-1');
  });

  it('unwraps OpenStack flavor envelopes for both context and workspace endpoints', async () => {
    const flavor = { id: 'flv-1', name: 'm1.medium', vcpus: 4, ram: 8192, disk: 40 };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ provider: 'openstack', flavors: [flavor] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [flavor] })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchOpenStackFlavors('https://api.test', 'token', 'ctx-1', 'RegionOne')).resolves.toEqual([flavor]);
    await expect(fetchWorkspaceOpenStackFlavors('https://api.test', 'token', 'RegionOne', 'ws-os')).resolves.toEqual([flavor]);
    expect(fetchMock.mock.calls[1]![0]).toBe('https://api.test/admin/openstack/flavors?regionId=RegionOne');
    expect(fetchMock.mock.calls[1]![1].headers['x-cloud-workspace-id']).toBe('ws-os');
  });

  it('routes issueOpenStackContainerExecToken through same-origin /api proxy when accessed via alias host', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'cexec.1', expiresAt: '2026-12-28T00:00:00Z', wsPath: '/ws/openstack/containers/c1/exec' })),
    );
    vi.stubGlobal('fetch', fetchMock);
    await issueOpenStackContainerExecToken('https://127.0.0.1:8443/api', 'token', 'c1');
    expect(fetchMock.mock.calls[0]![0]).toBe(`${window.location.origin}/api/admin/openstack/containers/c1/exec-token`);
  });

  it('forwards nodeId and nodeKey in issueOpenStackContainerProxySession for hybrid range nodes', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ proxyPath: '/container-proxy/r1/web/', expiresAt: '2026-12-28T00:00:00Z' })),
    );
    vi.stubGlobal('fetch', fetchMock);
    await issueOpenStackContainerProxySession('https://api.test', 'token', 'r1', undefined, { nodeId: 'ctr-web', nodeKey: 'ctr-web' });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ nodeId: 'ctr-web', nodeKey: 'ctr-web' });
  });
});
