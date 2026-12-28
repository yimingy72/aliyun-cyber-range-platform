import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '../../lib/admin-api';
import { AdminScreenCacheProvider } from '../../lib/admin-screen-cache';
import { beginRangeRecoveryIntent, readRangeRecoveryIntent } from '../../lib/range-recovery-intent';

const detailQueryState = vi.hoisted(() => ({ value: '' }));

function TopologyFlowCanvasMock({ mode = 'edit', nodes, onAddNode }: { mode?: 'edit' | 'readonly'; nodes: Array<{ id: string; label: string }>; onAddNode?: (kind: 'router' | 'switch' | 'ecs') => void }) {
  return (
    <section data-mode={mode} data-testid="topology-flow-workbench">
      <button onClick={() => onAddNode?.('ecs')} type="button">flow add ecs</button>
      {nodes.map(n => <span key={n.id}>{n.label}</span>)}
    </section>
  );
}

function createValidTopologyGraph(ecsLabel = 'checker') {
  return {
    schemaVersion: '2.0.0',
    nodes: [
      { id: 'router-1', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
      { id: 'switch-1', kind: 'switch', label: 'DMZ 交换机', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'public-entry', nat: { snatEnabled: false, dnatMappings: [] } },
      { id: 'host-1', kind: 'ecs', label: ecsLabel, zoneKey: 'dmz', role: 'entry', privateIp: '10.0.10.10', image: 'ubuntu', imageId: 'ubuntu', imageStrategy: { mode: 'fixed', imageId: 'ubuntu' }, instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] }, nics: [{ id: 'host-1-nic-1', switchId: 'switch-1', privateIp: '10.0.10.10', secondaryIps: [], securityGroupRules: [] }] },
    ],
    edges: [{ id: 'e1', fromNodeId: 'router-1', toNodeId: 'switch-1' }, { id: 'e2', fromNodeId: 'switch-1', toNodeId: 'host-1' }],
  };
}

const {
  fetchRangeInstanceDetailMock, fetchInstanceTypeAvailabilityMock, fetchPlatformImagesMock,
  fetchProvisionJobDetailMock, saveRangeInstanceDraftMock, applyRangeInstanceDraftMock,
  previewRangeInstanceDraftMock, saveRangeInstanceAsTemplateMock, runRangeInstanceNodeActionMock,
  triggerRangeActionMock, fetchRangeRecoveryStatusMock, pushMock, replaceMock, routerMock, sessionState, workspaceState,
} = vi.hoisted(() => {
  const pushMock = vi.fn();
  const replaceMock = vi.fn();
  return {
    fetchRangeInstanceDetailMock: vi.fn(), fetchInstanceTypeAvailabilityMock: vi.fn(),
    fetchPlatformImagesMock: vi.fn(), fetchProvisionJobDetailMock: vi.fn(),
    saveRangeInstanceDraftMock: vi.fn(), applyRangeInstanceDraftMock: vi.fn(),
    previewRangeInstanceDraftMock: vi.fn(), saveRangeInstanceAsTemplateMock: vi.fn(),
    runRangeInstanceNodeActionMock: vi.fn(), triggerRangeActionMock: vi.fn(),
    fetchRangeRecoveryStatusMock: vi.fn(), pushMock, replaceMock,
    routerMock: { push: pushMock, replace: replaceMock },
    sessionState: { token: 'dev-admin-token', profile: { id: 'admin', username: 'admin', role: 'admin' } as import('../../lib/admin-types').AdminProfile },
    workspaceState: { workspace: undefined as undefined | { id: string; provider: string; isReadOnly: boolean; capabilities: { provisioning: boolean; rangeProvisioning: boolean } } },
  };
});

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(detailQueryState.value), useRouter: () => routerMock }));
vi.mock('../../lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api')),
  fetchPackedImageTasks: async () => [],
  fetchRangeInstanceDetail: fetchRangeInstanceDetailMock,
  fetchInstanceTypeAvailability: fetchInstanceTypeAvailabilityMock,
  fetchPlatformImages: fetchPlatformImagesMock,
  fetchProvisionJobDetail: fetchProvisionJobDetailMock,
  saveRangeInstanceDraft: saveRangeInstanceDraftMock,
  applyRangeInstanceDraft: applyRangeInstanceDraftMock,
  previewRangeInstanceDraft: previewRangeInstanceDraftMock,
  saveRangeInstanceAsTemplate: saveRangeInstanceAsTemplateMock,
  runRangeInstanceNodeAction: runRangeInstanceNodeActionMock,
  triggerRangeAction: triggerRangeActionMock,
  fetchRangeRecoveryStatus: fetchRangeRecoveryStatusMock,
}));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: sessionState.token, profile: sessionState.profile, isReady: true, logout: vi.fn() }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState }));
vi.mock('./template-editor/topology-flow-canvas', () => ({ TopologyFlowCanvas: TopologyFlowCanvasMock }));

import { RangeInstanceDetailScreen } from './range-instance-detail-screen';

function useEnforcedPermissions(extra: string[] = []) {
  sessionState.profile = {
    id: 'reader', username: 'reader', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'workspace-a',
    permissionGrants: [{ scopeType: 'workspace', scopeId: 'workspace-a', permissions: ['module.range.access', 'range.orchestration.read', ...extra] }],
  };
  workspaceState.workspace = { id: 'workspace-a', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
  detailQueryState.value = '';
  sessionState.token = 'dev-admin-token';
  sessionState.profile = { id: 'admin', username: 'admin', role: 'admin' };
  workspaceState.workspace = undefined;
  fetchPlatformImagesMock.mockResolvedValue({ items: [] });
  fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: null, matches: [] });
});
afterEach(cleanup);

describe('RangeInstanceDetailScreen security, permission & recovery invariants', () => {
  it('protects unsaved topology edits before leaving and validates returnTo', async () => {
    detailQueryState.value = 'returnTo=%2Fadmin%2Fworkbench%3FinstanceView%3Dcurrent';
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph() });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(await screen.findByRole('button', { name: 'flow add ecs' }));
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/workbench?instanceView=current'));
  });

  it('isolates credentials/controls by permission, keeps foreign class detail read-only, and clears state on scope revoke', async () => {
    useEnforcedPermissions(['range.credentials.read']);
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph('受控节点'),
      runtimeCredentials: { 'host-1': { username: 'root', password: 'credential-only' } },
    });
    const view = render(<AdminScreenCacheProvider><RangeInstanceDetailScreen rangeId="range-1" /></AdminScreenCacheProvider>);
    await screen.findByRole('button', { name: '打开 VNC' });
    expect(screen.queryByRole('button', { name: '实例操作' })).toBeNull();

    useEnforcedPermissions();
    fetchRangeInstanceDetailMock.mockReturnValue(new Promise(() => {}));
    view.rerender(<AdminScreenCacheProvider><RangeInstanceDetailScreen rangeId="range-1" /></AdminScreenCacheProvider>);
    expect(screen.queryByRole('button', { name: '打开 VNC' })).toBeNull();
    expect(document.body.textContent).not.toContain('credential-only');
    cleanup();

    useEnforcedPermissions(['range.orchestration.read_all', 'range.orchestration.control', 'range.credentials.read']);
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1', ownerUserId: 'another-owner', status: 'running', source: 'class', readOnly: true,
      teachingContext: { className: '一班', username: '学员甲', taskName: '练习', questionName: '操作题' },
      runtimeTopologyGraph: createValidTopologyGraph(), runtimeCredentials: { 'host-1': { username: 'root', password: 'private-value' } },
    });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    await screen.findByText('一班 · 学员甲 · 练习 · 操作题');
    expect(screen.queryByRole('button', { name: /打开 VNC|复制密码|实例操作/ })).toBeNull();
    expect(document.body.textContent).not.toContain('private-value');
  });

  it('lets an accepted recovery receipt beat a late 4xx POST error and rejects stale receipts after scope change', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'create_failed', runtimeTopologyGraph: createValidTopologyGraph() });
    let rejectWrite!: (error: Error) => void;
    triggerRangeActionMock.mockReturnValue(new Promise((_resolve, reject) => { rejectWrite = reject; }));
    fetchRangeRecoveryStatusMock.mockResolvedValue({ state: 'accepted', jobId: 'accepted-job' });
    fetchProvisionJobDetailMock.mockResolvedValue({ job: { id: 'accepted-job', jobType: 'retry', status: 'running' }, steps: [] });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.click(await screen.findByRole('button', { name: '重试创建' }));
    await waitFor(() => expect(fetchProvisionJobDetailMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'accepted-job'));
    await act(async () => rejectWrite(new AdminApiError(409)));
    expect(screen.queryByRole('button', { name: '安全重试原请求' })).toBeNull();
    expect(triggerRangeActionMock).toHaveBeenCalledTimes(1);
    cleanup();

    vi.clearAllMocks(); window.sessionStorage.clear();
    const scopeA = { apiBaseUrl: 'http://localhost:3001', userId: 'admin', workspaceId: '', rangeId: 'range-1' };
    const scopeB = { ...scopeA, workspaceId: 'space-b' };
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'create_failed', runtimeTopologyGraph: createValidTopologyGraph() });
    let finishOld!: (value: unknown) => void;
    fetchRangeRecoveryStatusMock.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    triggerRangeActionMock.mockRejectedValue(new Error('lost response'));
    const view = render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.click(await screen.findByRole('button', { name: '重试创建' }));
    await waitFor(() => expect(fetchRangeRecoveryStatusMock).toHaveBeenCalledTimes(1));
    const original = readRangeRecoveryIntent(scopeA)!;
    workspaceState.workspace = { id: 'space-b', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } };
    const next = beginRangeRecoveryIntent(scopeB, 'destroy');
    view.rerender(<RangeInstanceDetailScreen rangeId="range-1" />);
    await act(async () => finishOld({ state: 'rejected', errorCode: 'OLD_REJECTION' }));
    expect(readRangeRecoveryIntent(scopeA)).toEqual(original);
    expect(readRangeRecoveryIntent(scopeB)).toEqual(next);
    expect(screen.queryByText(/OLD_REJECTION/)).toBeNull();
  });
});
