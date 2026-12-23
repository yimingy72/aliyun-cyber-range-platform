import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileTemplateTopology } from '@aliyun-cyber-range/scenario-runtime';
import { buildRangeChangeApproval } from '../../../api/src/admin/range-draft-change-policy';

const detailQueryState = vi.hoisted(() => ({ value: '' }));

type TopologyFlowCanvasMockProps = {
  mode?: 'edit' | 'readonly';
  edges: Array<{ id: string }>;
  nodes: Array<{ id: string; label: string; kind: string }>;
  onAddNode?: (kind: 'router' | 'switch' | 'ecs') => void;
  onConnect?: (connection: { source: string; target: string }) => void;
  onDeleteSelection?: () => void;
  onLayoutAll?: () => void;
  onNodeActivate?: (nodeId: string) => void;
  onPositionsCommit?: (positions: Array<{ id: string; position: { x: number; y: number } }>) => void;
  onRedo?: () => void;
  onSelectionChange?: (selection: { nodeIds: string[]; edgeIds: string[] }) => void;
  onUndo?: () => void;
  onViewportCommit?: (viewport: { x: number; y: number; zoom: number }) => void;
};

function TopologyFlowCanvasMock({
  edges,
  mode = 'edit',
  nodes,
  onAddNode,
  onConnect,
  onDeleteSelection,
  onLayoutAll,
  onNodeActivate,
  onPositionsCommit,
  onRedo,
  onSelectionChange,
  onUndo,
  onViewportCommit,
}: TopologyFlowCanvasMockProps) {
  const switchNode = nodes.find((node) => node.kind === 'switch');
  const ecsNode = nodes.find((node) => node.kind === 'ecs');

  return (
    <section data-mode={mode} data-testid="topology-flow-workbench">
      <output data-testid="flow-edge-count">{edges.length}</output>
      <button onClick={() => onAddNode?.('ecs')} type="button">flow add ecs</button>
      <button
        disabled={!switchNode || !ecsNode}
        onClick={() => {
          if (switchNode && ecsNode) {
            onConnect?.({ source: switchNode.id, target: ecsNode.id });
          }
        }}
        type="button"
      >
        flow connect switch ecs
      </button>
      <button onClick={() => onDeleteSelection?.()} type="button">flow delete selection</button>
      <button
        onClick={() => onPositionsCommit?.(
          nodes.map((node, index) => ({
            id: node.id,
            position: { x: 160 + index * 120, y: 220 + index * 80 },
          })),
        )}
        type="button"
      >
        flow commit positions
      </button>
      <button onClick={() => onViewportCommit?.({ x: -80, y: 40, zoom: 1.2 })} type="button">
        flow commit viewport
      </button>
      <button onClick={() => onLayoutAll?.()} type="button">flow layout all</button>
      <button onClick={() => onUndo?.()} type="button">flow undo</button>
      <button onClick={() => onRedo?.()} type="button">flow redo</button>
      {nodes.map((node) => (
        <button
          key={node.id}
          onClick={() => {
            onSelectionChange?.({ nodeIds: [node.id], edgeIds: [] });
            onNodeActivate?.(node.id);
          }}
          type="button"
        >
          {node.label}
        </button>
      ))}
    </section>
  );
}

function createValidTopologyGraph(ecsLabel = 'checker') {
  return {
    schemaVersion: '2.0.0',
    nodes: [
      {
        id: 'router-1',
        kind: 'router',
        label: 'Router',
        routeRole: 'egress',
        egressType: 'internet',
        bindEip: false,
      },
      {
        id: 'switch-1',
        kind: 'switch',
        label: 'DMZ 交换机',
        zoneKey: 'dmz',
        cidr: '10.0.10.0/24',
        purpose: 'public-entry',
        nat: {
          snatEnabled: false,
          dnatMappings: [{
            key: 'dnat-entry',
            targetHostId: 'host-1',
            externalPort: 22,
            internalPort: 22,
            protocol: 'tcp',
          }],
        },
      },
      {
        id: 'host-1',
        kind: 'ecs',
        label: ecsLabel,
        zoneKey: 'dmz',
        role: 'entry',
        privateIp: '10.0.10.10',
        image: 'aliyun_linux_3_x64_20G_alibase',
        imageId: 'aliyun_linux_3_x64_20G_alibase',
        imageStrategy: { mode: 'fixed', imageId: 'aliyun_linux_3_x64_20G_alibase' },
        instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
        nics: [{
          id: 'host-1-nic-1',
          switchId: 'switch-1',
          privateIp: '10.0.10.10',
          secondaryIps: [],
          securityGroupRules: [],
        }],
      },
    ],
    edges: [
      { id: 'edge-router-switch', fromNodeId: 'router-1', toNodeId: 'switch-1' },
      { id: 'edge-switch-ecs', fromNodeId: 'switch-1', toNodeId: 'host-1' },
    ],
  };
}

const {
  fetchRangeInstanceDetailMock,
  fetchInstanceTypeAvailabilityMock,
  fetchPlatformImagesMock,
  fetchProvisionJobDetailMock,
  saveRangeInstanceDraftMock,
  discardRangeInstanceDraftMock,
  applyRangeInstanceDraftMock,
  syncRangeInstanceTemplateMock,
  previewRangeInstanceDraftMock,
  saveRangeInstanceAsTemplateMock,
  runRangeInstanceNodeActionMock,
  previewRangeInstanceNodeResetMock,
  resetRangeInstanceNodeMock,
  triggerRangeActionMock,
  fetchRangeRecoveryStatusMock,
  writeTextMock,
  pushMock,
  replaceMock,
  routerMock,
  sessionState,
  workspaceState,
} = vi.hoisted(() => {
  const pushMock = vi.fn();
  const replaceMock = vi.fn();

  return {
    fetchRangeInstanceDetailMock: vi.fn(),
    fetchInstanceTypeAvailabilityMock: vi.fn(),
    fetchPlatformImagesMock: vi.fn(),
    fetchProvisionJobDetailMock: vi.fn(),
    saveRangeInstanceDraftMock: vi.fn(),
    discardRangeInstanceDraftMock: vi.fn(),
    applyRangeInstanceDraftMock: vi.fn(),
    syncRangeInstanceTemplateMock: vi.fn(),
    previewRangeInstanceDraftMock: vi.fn(),
    saveRangeInstanceAsTemplateMock: vi.fn(),
    runRangeInstanceNodeActionMock: vi.fn(),
    previewRangeInstanceNodeResetMock: vi.fn(),
    resetRangeInstanceNodeMock: vi.fn(),
    triggerRangeActionMock: vi.fn(),
    fetchRangeRecoveryStatusMock: vi.fn(),
    writeTextMock: vi.fn(),
    pushMock,
    replaceMock,
    routerMock: {
      push: pushMock,
      replace: replaceMock,
    },
    sessionState: { token: 'dev-admin-token', profile: { id: 'admin', username: 'admin', role: 'admin' } as import('../../lib/admin-types').AdminProfile },
    workspaceState: { workspace: undefined as undefined | { id: string; provider: string; isReadOnly: boolean; capabilities: { provisioning: boolean; rangeProvisioning: boolean } } },
  };
});

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(detailQueryState.value),
  useRouter: () => routerMock,
}));

vi.mock('../../lib/admin-api', async () => ({
  ...await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api'),
  fetchPackedImageTasks: async () => [],
  fetchRangeInstanceDetail: fetchRangeInstanceDetailMock,
  fetchInstanceTypeAvailability: fetchInstanceTypeAvailabilityMock,
  fetchPlatformImages: fetchPlatformImagesMock,
  fetchProvisionJobDetail: fetchProvisionJobDetailMock,
  saveRangeInstanceDraft: saveRangeInstanceDraftMock,
  discardRangeInstanceDraft: discardRangeInstanceDraftMock,
  applyRangeInstanceDraft: applyRangeInstanceDraftMock,
  syncRangeInstanceTemplate: syncRangeInstanceTemplateMock,
  previewRangeInstanceDraft: previewRangeInstanceDraftMock,
  saveRangeInstanceAsTemplate: saveRangeInstanceAsTemplateMock,
  runRangeInstanceNodeAction: runRangeInstanceNodeActionMock,
  previewRangeInstanceNodeReset: previewRangeInstanceNodeResetMock,
  resetRangeInstanceNode: resetRangeInstanceNodeMock,
  triggerRangeAction: triggerRangeActionMock,
  fetchRangeRecoveryStatus: fetchRangeRecoveryStatusMock,
}));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    token: sessionState.token,
    profile: sessionState.profile,
    isReady: true,
    logout: vi.fn(),
  }),
}));

vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => workspaceState,
}));

vi.mock('./template-editor/topology-flow-canvas', () => ({
  TopologyFlowCanvas: TopologyFlowCanvasMock,
}));

import { RangeInstanceDetailScreen } from './range-instance-detail-screen';
import { AdminPageCache } from './admin-page-cache';
import { AdminScreenCacheProvider } from '../../lib/admin-screen-cache';
import { beginRangeRecoveryIntent, readRangeRecoveryIntent } from '../../lib/range-recovery-intent';
import { AdminApiError } from '../../lib/admin-api';

describe('RangeInstanceDetailScreen', () => {
  it.each([
    ['/admin/workbench?instancePage=2', '/admin/ranges?owner=all&instanceId=range-1&returnTo=%2Fadmin%2Fworkbench%3FinstancePage%3D2'],
    ['https://external.example/admin/workbench?instancePage=2', '/admin/ranges?owner=all&instanceId=range-1'],
  ])('returns to the exact instance list with only a validated workbench return (%s)', async (returnTo, expected) => {
    detailQueryState.value = new URLSearchParams({
      listReturnTo: '/admin/ranges?owner=all&instanceId=range-1',
      returnTo,
    }).toString();
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running' });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.click(await screen.findByRole('button', { name: '返回编排实例' }));
    expect(pushMock).toHaveBeenCalledWith(expected);
  });

  it.each([
    ['/admin/ranges', '/admin/ranges?returnTo=%2Fadmin%2Fworkbench'],
    ['/admin/ranges?owner=mine&view=history&search=original&status=destroyed&page=2&unexpected=ignored',
      '/admin/ranges?owner=mine&view=history&search=original&status=destroyed&page=2&returnTo=%2Fadmin%2Fworkbench'],
  ])('preserves the authorized list context from %s', async (listReturnTo, expected) => {
    detailQueryState.value = new URLSearchParams({ listReturnTo, returnTo: '/admin/workbench' }).toString();
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running' });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.click(await screen.findByRole('button', { name: '返回编排实例' }));
    expect(pushMock).toHaveBeenCalledWith(expected);
  });

  it('protects an edited instance topology before returning to the workbench', async () => {
    detailQueryState.value = 'returnTo=%2Fadmin%2Fworkbench%3FinstanceView%3Dcurrent';
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph() });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(await screen.findByRole('button', { name: 'flow add ecs' }));
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/workbench?instanceView=current'));
    expect(saveRangeInstanceDraftMock).not.toHaveBeenCalled();
  });


  function useEnforcedPermissions(extra: string[] = []) {
    sessionState.profile = { id: 'reader', username: 'reader', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'workspace-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'workspace-a', permissions: ['module.range.access', 'range.orchestration.read', ...extra] }] };
    workspaceState.workspace = { id: 'workspace-a', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } };
  }

  it('reads its original directory and topology without job, image, write or credential requests', async () => {
    useEnforcedPermissions();
    fetchPlatformImagesMock.mockClear(); fetchInstanceTypeAvailabilityMock.mockClear(); runRangeInstanceNodeActionMock.mockClear();
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', lastJobId: 'private-job',
      runtimeTopologyGraph: createValidTopologyGraph('只读节点'), runtimeCredentials: { 'host-1': { username: 'root', password: 'hidden-password' } } });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    await screen.findByText('只读节点');
    expect(screen.queryByRole('button', { name: '实例操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '打开 VNC' })).toBeNull();
    expect(screen.queryByRole('button', { name: '镜像导出' })).toBeNull();
    expect(screen.queryByRole('button', { name: '复制密码' })).toBeNull();
    fireEvent.mouseDown(screen.getByRole('tab', { name: '拓扑结构' }));
    expect((await screen.findByTestId('topology-flow-workbench')).getAttribute('data-mode')).toBe('readonly');
    fireEvent.click(screen.getByRole('button', { name: 'flow add ecs' }));
    fireEvent.click(screen.getByRole('button', { name: 'flow delete selection' }));
    expect(screen.queryByRole('button', { name: '保存草稿' })).toBeNull();
    expect(screen.queryByRole('button', { name: '预览变更' })).toBeNull();
    expect(screen.queryByRole('button', { name: '另存为新拓扑' })).toBeNull();
    expect(fetchProvisionJobDetailMock).not.toHaveBeenCalled();
    expect(fetchPlatformImagesMock).not.toHaveBeenCalled();
    expect(fetchInstanceTypeAvailabilityMock).not.toHaveBeenCalled();
    expect(saveRangeInstanceDraftMock).not.toHaveBeenCalled();
    expect(runRangeInstanceNodeActionMock).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('hidden-password');
  });

  it('keeps control and VNC independent from topology writing and image packing', async () => {
    useEnforcedPermissions(['range.orchestration.control']);
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', cloudProvider: 'alibaba_cloud', runtimeTopologyGraph: createValidTopologyGraph() });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    await screen.findByText('checker');
    expect(screen.getByRole('button', { name: '实例操作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '打开 VNC' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter', code: 'Enter' });
    await screen.findByRole('menuitem', { name: '重置系统盘' });
    expect(screen.queryByRole('menuitem', { name: '二次打包镜像' })).toBeNull();
  });

  it('requires both writing and control for apply while keeping a write-only draft editable', async () => {
    useEnforcedPermissions(['range.orchestration.write']);
    fetchPlatformImagesMock.mockClear(); fetchInstanceTypeAvailabilityMock.mockClear();
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph() });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    expect((await screen.findByTestId('topology-flow-workbench')).getAttribute('data-mode')).toBe('edit');
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '预览变更' })).toBeNull();
    expect(screen.queryByRole('button', { name: '另存为新拓扑' })).toBeNull();
    expect(fetchPlatformImagesMock).not.toHaveBeenCalled();
  });

  it('removes the old topology, dialogs and late responses on a permission or workspace change', async () => {
    useEnforcedPermissions(['range.orchestration.write', 'range.template.write']);
    fetchRangeInstanceDetailMock.mockReset();
    let resolveOld!: (value: unknown) => void;
    fetchRangeInstanceDetailMock.mockResolvedValueOnce({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph('原权限节点') })
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph('新权限节点') });
    const view = render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(await screen.findByRole('button', { name: '另存为新拓扑' }));
    expect(screen.getByRole('dialog', { name: '另存为新拓扑' })).toBeTruthy();
    useEnforcedPermissions();
    view.rerender(<RangeInstanceDetailScreen rangeId="range-1" />);
    await waitFor(() => expect(fetchRangeInstanceDetailMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog', { name: '另存为新拓扑' })).toBeNull();
    expect(screen.queryByText('原权限节点')).toBeNull();
    workspaceState.workspace = { ...workspaceState.workspace!, id: 'workspace-b' };
    view.rerender(<RangeInstanceDetailScreen rangeId="range-1" />);
    await act(async () => resolveOld({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph('迟到节点') }));
    expect(screen.queryByText('迟到节点')).toBeNull();
    expect(fetchRangeInstanceDetailMock).toHaveBeenCalledTimes(2);
  });

  it('keeps VNC and saved credentials readable without granting lifecycle control', async () => {
    useEnforcedPermissions(['range.credentials.read']);
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph(),
      runtimeCredentials: { 'host-1': { username: 'root', password: 'credential-only' } } });
    const view = render(<RangeInstanceDetailScreen rangeId="range-1" />);
    await screen.findByRole('button', { name: '打开 VNC' });
    expect(screen.getByRole('button', { name: '复制密码' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '更多操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '实例操作' })).toBeNull();
    useEnforcedPermissions();
    fetchRangeInstanceDetailMock.mockReturnValue(new Promise(() => {}));
    view.rerender(<RangeInstanceDetailScreen rangeId="range-1" />);
    expect(screen.queryByRole('button', { name: '打开 VNC' })).toBeNull();
    expect(screen.queryByRole('button', { name: '复制密码' })).toBeNull();
    expect(document.body.textContent).not.toContain('credential-only');
  });

  it('keeps foreign class detail read-only even when the reader has controls and credentials for their own instances', async () => {
    useEnforcedPermissions(['range.orchestration.read_all', 'range.orchestration.control', 'range.orchestration.write',
      'range.credentials.read', 'range.template.write', 'range.image.write', 'range.image.private.read']);
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', ownerUserId: 'another-owner', status: 'running', source: 'class', readOnly: true,
      teachingContext: { className: '应用一班', username: '学员甲', taskName: '练习', questionName: '操作题' },
      runtimeTopologyGraph: createValidTopologyGraph(), runtimeCredentials: { 'host-1': { username: 'root', password: 'private-value' } } });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    const context = await screen.findByText('应用一班 · 学员甲 · 练习 · 操作题');
    const overview = context.closest<HTMLElement>('.range-instance-overview-grid');
    expect(overview?.dataset.readOnly).toBe('true');
    expect(overview?.style.gridTemplateColumns).toBe('');
    expect(screen.queryByRole('button', { name: /打开 VNC|复制密码|实例操作|镜像导出/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: '拓扑结构' })).toBeNull();
    expect(document.body.textContent).not.toContain('private-value');
  });

  it('keeps failed resource information readable while recovery actions require separate permissions', async () => {
    useEnforcedPermissions(['range.orchestration.destroy']);
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'create_failed', errorSummary: '云容量不足', runtimeTopologyGraph: createValidTopologyGraph() });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    await screen.findByText('云容量不足');
    expect(screen.getByRole('button', { name: '回收资源' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重试创建' })).toBeNull();
    expect(fetchProvisionJobDetailMock).not.toHaveBeenCalled();
  });

  it('holds enforced credential detail outside the shared cache and rereads on reentry', async () => {
    useEnforcedPermissions(['range.credentials.read']);
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph('受控节点'),
      runtimeCredentials: { 'host-1': { username: 'root', password: 'controlled-password' } } });
    const view = (visible: boolean) => <AdminScreenCacheProvider>{visible ? <RangeInstanceDetailScreen rangeId="range-1" /> : <p>其它页面</p>}</AdminScreenCacheProvider>;
    const { rerender } = render(view(true));
    await screen.findByText('受控节点');
    expect(screen.getByRole('button', { name: '复制密码' })).toBeTruthy();
    rerender(view(false)); rerender(view(true));
    expect(screen.getByRole('status', { name: '正在加载实例详情' })).toBeTruthy();
    await screen.findByText('受控节点');
    expect(fetchRangeInstanceDetailMock).toHaveBeenCalledTimes(2);
  });

  const recoveryScopeFixture = { apiBaseUrl: 'http://localhost:3001', userId: 'admin', workspaceId: '', rangeId: 'range-1' };

  it('recovery-intake: an accepted receipt wins over a late 4xx from the original POST', async () => {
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
    expect(screen.getByText('原请求已受理，正在跟踪任务。')).toBeTruthy();
    expect(triggerRangeActionMock).toHaveBeenCalledTimes(1);
  });

  it.each(['workspace', 'user', 'unmount', 'range', 'api'] as const)('recovery-intake: rejects a late old receipt after changing %s', async change => {
    fetchRangeInstanceDetailMock.mockImplementation(async (_base, _token, id) => ({ id, name: id, status: 'create_failed', runtimeTopologyGraph: createValidTopologyGraph() }));
    let finishOld!: (value: unknown) => void;
    fetchRangeRecoveryStatusMock.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    triggerRangeActionMock.mockRejectedValue(new Error('lost response'));
    const view = render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.click(await screen.findByRole('button', { name: '重试创建' }));
    await waitFor(() => expect(fetchRangeRecoveryStatusMock).toHaveBeenCalledTimes(1));
    const original = readRangeRecoveryIntent(recoveryScopeFixture)!;
    const nextScope = { ...recoveryScopeFixture };
    if (change === 'workspace') {
      workspaceState.workspace = { id: 'space-b', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } };
      nextScope.workspaceId = 'space-b';
    }
    if (change === 'user') { sessionState.profile = { id: 'another', username: 'another', role: 'user' }; nextScope.userId = 'another'; }
    if (change === 'range') nextScope.rangeId = 'range-other';
    if (change === 'api') nextScope.apiBaseUrl = 'http://another.invalid';
    if (change === 'unmount') { view.unmount(); nextScope.userId = 'another'; }
    const next = beginRangeRecoveryIntent(nextScope, 'destroy');
    if (change !== 'unmount') view.rerender(<RangeInstanceDetailScreen rangeId={nextScope.rangeId} apiBaseUrl={nextScope.apiBaseUrl} />);
    await act(async () => finishOld({ state: 'rejected', errorCode: 'OLD_REJECTION' }));
    expect(readRangeRecoveryIntent(recoveryScopeFixture)).toEqual(original);
    expect(readRangeRecoveryIntent(nextScope)).toEqual(next);
    expect(screen.queryByText(/OLD_REJECTION/)).toBeNull();
    expect(triggerRangeActionMock).toHaveBeenCalledTimes(1);
  });

  it('shows exact returned DNS proof and preserves cloud Running after a failed single readback', async () => {
    const graph = createValidTopologyGraph('域成员');
    const host = graph.nodes.find((node) => node.kind === 'ecs')! as Record<string, unknown>;
    host.dns = { servers: ['10.0.50.10'], nicIds: ['host-1-nic-1'] };
    const proof = { status: 'failed', method: 'readback', expected: [{ nicId: 'host-1-nic-1', privateIp: '10.0.10.10', servers: ['10.0.50.10'] }], actual: [{ nicId: 'host-1-nic-1', privateIp: '10.0.10.10', servers: ['10.0.50.11'] }], resolutionStatus: 'not_requested' };
    const detail = { id: 'range-1', status: 'running', nodeStatuses: { 'host-1': 'Running' }, runtimeTopologyGraph: graph };
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValueOnce(detail).mockResolvedValue({ ...detail, dnsVerification: { 'host-1': proof } });
    runRangeInstanceNodeActionMock.mockReset();
    let finish!: (value: unknown) => void;
    runRangeInstanceNodeActionMock.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    applyRangeInstanceDraftMock.mockClear();
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    const button = await screen.findByRole('button', { name: '核验 DNS' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(runRangeInstanceNodeActionMock).toHaveBeenCalledTimes(1);
    expect(runRangeInstanceNodeActionMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'range-1', 'host-1', 'verify-dns', {});
    expect((screen.getByRole('button', { name: '核验中...' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish({ status: 'failed', action: 'verify-dns', dnsVerification: proof }));
    expect(await screen.findByText(/DNS 核验未通过.*实例不会自动重建/)).toBeTruthy();
    expect(screen.getByText('DNS 验证失败')).toBeTruthy();
    expect(screen.getAllByText('运行中').length).toBeGreaterThan(0);
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
  });

  it('shows a separate DNS proof state for a configured deployed host', async () => {
    const graph = createValidTopologyGraph('域成员');
    const host = graph.nodes.find((node) => node.kind === 'ecs')! as Record<string, unknown>;
    host.dns = { servers: ['10.0.50.10'], nicIds: ['ecs-1-nic-1'] };
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', nodeStatuses: { [String(host.id)]: 'Running' }, runtimeTopologyGraph: graph });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    expect(await screen.findByText('DNS 未验证')).toBeTruthy();
    expect(screen.getAllByText('运行中').length).toBeGreaterThan(0);
  });
  beforeEach(() => {
    detailQueryState.value = '';
    pushMock.mockReset();
    window.sessionStorage.clear();
    previewRangeInstanceNodeResetMock.mockReset();resetRangeInstanceNodeMock.mockReset();
    fetchRangeRecoveryStatusMock.mockReset();
    fetchRangeRecoveryStatusMock.mockResolvedValue({ state: 'unconfirmed' });
    workspaceState.workspace = undefined;
    applyRangeInstanceDraftMock.mockReset();
    saveRangeInstanceDraftMock.mockReset();
    previewRangeInstanceDraftMock.mockReset();
    saveRangeInstanceAsTemplateMock.mockReset();
    syncRangeInstanceTemplateMock.mockReset();
    previewRangeInstanceDraftMock.mockImplementation(async (_base, _token, id, revision) => ({
      id: 'preview-1', rangeInstanceId: id, kind: 'expected-topology-diff', expectedDraftRevision: revision,
      previewToken: 'preview-token-1', expiresAt: new Date(Date.now() + 300000).toISOString(), sourceDigest: 'source-1',
      addedHosts: [], deletedHosts: [], ruleChanges: [{ nodeId: 'switch-1', name: 'DMZ 交换机', nodeKind: 'switch' }],
      resourceChanges: [], allowDnatRemoval: false, allowSnatRemoval: false,
    }));
    saveRangeInstanceAsTemplateMock.mockResolvedValue({ id: 'template-new', templateId: 'template-new', name: '新拓扑', visibility: 'private', rangeInstanceId: 'range-1', sourceDraftRevision: 1 });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    sessionState.token = 'dev-admin-token';
    sessionState.profile = { id: 'admin', username: 'admin', role: 'admin' };
    fetchProvisionJobDetailMock.mockReset();
    fetchProvisionJobDetailMock.mockResolvedValue({ job: { id: 'job-1', jobType: 'update', status: 'succeeded' }, steps: [] });
    triggerRangeActionMock.mockReset();
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: true,
      matches: [],
      warning: null,
    });
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });
    writeTextMock.mockReset();
    writeTextMock.mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: {
        writeText: writeTextMock,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens a read-only reset preview, requires the node name, and follows the accepted reset job',async()=>{
    workspaceState.workspace={id:'space-reset',provider:'alibaba_cloud',isReadOnly:false,capabilities:{provisioning:true,rangeProvisioning:true}};
    const detail={id:'range-1',status:'running',cloudProvider:'alibaba_cloud',runtimeTopologyGraph:createValidTopologyGraph('Smoke Node'),nodeStatuses:{'host-1':'Running'}};
    fetchRangeInstanceDetailMock.mockResolvedValue(detail);
    const preview={rangeInstanceId:'range-1',nodeId:'host-1',nodeName:'Smoke Node',instanceId:'i-temp',systemDiskId:'d-temp',imageId:'m-source',planDigest:'a'.repeat(64),
      originalPowerState:'Running',dataDiskIds:[],regionId:'cn-beijing',accountUid:'1',hasDns:false,expiresAt:null,destructive:true};
    previewRangeInstanceNodeResetMock.mockResolvedValue(preview);resetRangeInstanceNodeMock.mockResolvedValue({status:'accepted',action:'reset',jobId:'reset-job'});
    fetchProvisionJobDetailMock.mockResolvedValue({job:{id:'reset-job',jobType:'reset',status:'succeeded'},steps:[]});
    render(<RangeInstanceDetailScreen rangeId="range-1"/>);
    fireEvent.keyDown(await screen.findByRole('button',{name:'更多操作'}),{key:'Enter',code:'Enter'});
    fireEvent.click(await screen.findByRole('menuitem',{name:'重置系统盘'}));
    await screen.findByText('d-temp');expect(resetRangeInstanceNodeMock).not.toHaveBeenCalled();
    expect(previewRangeInstanceNodeResetMock).toHaveBeenCalledWith('http://localhost:3001','dev-admin-token','range-1','host-1','space-reset');
    fireEvent.change(screen.getByLabelText('确认重置节点名称'),{target:{value:'Smoke Node'}});
    fireEvent.click(screen.getByRole('button',{name:'确认清空系统盘并重置'}));
    await screen.findByText('节点系统盘重置完成，原主机、网络及电源状态已核验。');
    expect(resetRangeInstanceNodeMock).toHaveBeenCalledTimes(1);
    expect(fetchProvisionJobDetailMock).toHaveBeenCalledWith('http://localhost:3001','dev-admin-token','reset-job');
    expect(screen.queryByRole('dialog')).toBeNull();expect(screen.getByRole('button',{name:'更多操作'})).toBeTruthy();
  });

  it('keeps draft editing available while the workspace blocks resource apply', async () => {
    workspaceState.workspace = { id: 'tencent-space', provider: 'tencent_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: false } };
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph() });
    applyRangeInstanceDraftMock.mockClear();
    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    const applyButton = await screen.findByRole('button', { name: '预览变更' });
    expect((applyButton as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '保存草稿' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(applyButton);
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
  });

  it.each(['succeeded', 'failed'])('tracks apply through %s and refreshes the runtime snapshot', async (status) => {
    const original = {
      id: 'range-1', templateId: 'template-1', status: 'running', draftRevision: 0,
      runtimeTopologyGraph: createValidTopologyGraph(),
    };
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValueOnce(original).mockResolvedValue({
      ...original, runtimeTopologyGraph: createValidTopologyGraph('应用后的主机'),
    });
    saveRangeInstanceDraftMock.mockResolvedValue({ ...original, draftRevision: 1, draftTopologyGraph: createValidTopologyGraph() });
    const job = { id: 'job-apply', jobType: 'update', status: 'pending' };
    applyRangeInstanceDraftMock.mockResolvedValue(job);
    fetchProvisionJobDetailMock.mockResolvedValueOnce({ job, steps: [] }).mockResolvedValue({
      job: { ...job, status, errorSummary: status === 'failed' ? '容量不足，应用失败' : null }, steps: [],
    });
    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(screen.getByRole('button', { name: '预览变更' }));
    const confirmation = await screen.findByRole('dialog', { name: '确认应用变更' });
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole('button', { name: '确认应用变更' }));
    await screen.findByText('实例配置变更正在应用。');
    expect((screen.getByRole('button', { name: '预览变更' }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: '应用后的主机' })).toBeTruthy(), { timeout: 4000 });
    expect(fetchProvisionJobDetailMock).toHaveBeenCalledTimes(2);
    expect((screen.getByRole('button', { name: '预览变更' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(status === 'succeeded' ? '实例配置变更已应用。' : '容量不足，应用失败')).toBeTruthy();
  });

  it('renders overview, node directory, and topology tabs from the runtime snapshot', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      resourceSummary: {
        mode: 'opentofu',
        dnatEntryIds: { 'dnat-ecs-1-22': 'fwd-1' },
        snatEntryIds: { 'snat-zone-1': 'snat-1', 'snat-zone-2': 'snat-2' },
        hostIds: { 'host-1': 'i-overview' },
        cloudReleaseDeadlines: { 'host-1': { provider: 'alibaba_cloud', platformExpiresAt: '2026-07-09T12:00:00Z',
          creationPhaseStartedAt: '2026-07-06T10:00:00Z', cloudReleaseAt: '2026-07-09T12:05:00Z',
          sourceProvisionJobId: 'job', status: 'verified', instanceId: 'i-overview' } },
      },
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [{ id: 'host-1', kind: 'ecs', data: { label: 'ECS 1' } }],
        edges: [],
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    expect((await screen.findAllByText('实例名')).length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: '实例详情' })).toBeTruthy();
    const overview = screen.getByText('平台到期').closest('section')!;
    expect(within(overview).queryByText('云端兜底')).toBeNull();
    expect(overview.textContent).not.toContain('台已核验');
    expect(screen.queryByText('已核验')).toBeNull();
    expect(screen.queryByText(/^云端 /)).toBeNull();
    expect(runRangeInstanceNodeActionMock).not.toHaveBeenCalled();
    expect(triggerRangeActionMock).not.toHaveBeenCalled();
    expect(await screen.findByRole('tablist', { name: '实例详情视图切换' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '节点目录' })).toBeTruthy();
    expect((await screen.findAllByText('ECS 1')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '打开 VNC' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '更多操作' })).toBeTruthy();
    expect(screen.getAllByText('root / 暂无')).toHaveLength(1);
    fireEvent.mouseDown(screen.getByRole('tab', { name: '拓扑结构' }));
    expect(screen.getByRole('button', { name: '保存草稿' }).getAttribute('data-variant')).toBe('outline');
    expect(screen.getByRole('button', { name: '预览变更' }).getAttribute('data-variant')).toBe('outline');
    expect(screen.getByRole('button', { name: '另存为新拓扑' }).getAttribute('data-variant')).toBe('default');
    expect(screen.getByText('公网IP（DNAT IP）')).toBeTruthy();
    expect(screen.getByText('DNAT 已下发 1 条 / SNAT 已下发 2 条')).toBeTruthy();
  });

  it('shows concrete primary and auxiliary private IPs instead of linked subnet CIDRs', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [
          { id: 'switch-1', kind: 'switch', cidr: '10.0.0.0/24' },
          {
            id: 'host-2',
            kind: 'ecs',
            data: { label: 'ECS 2' },
            nics: [
              {
                id: 'host-2-nic-1',
                switchId: 'switch-1',
                privateIp: '10.0.0.20',
                secondaryIps: ['10.0.0.21'],
                securityGroupRules: [],
              },
            ],
          },
        ],
        edges: [],
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    const nodeRow = (await screen.findByText('ECS 2')).closest('.range-instance-directory-row');
    expect(nodeRow).not.toBeNull();
    expect(nodeRow?.textContent).not.toContain('10.0.0.0/24');
    expect(nodeRow?.textContent).toContain('10.0.0.20');
    expect(nodeRow?.textContent).toContain('10.0.0.21');
  });

  it('blocks applying an instance draft with duplicate DNAT external ports', async () => {
    saveRangeInstanceDraftMock.mockReset();
    applyRangeInstanceDraftMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [
          {
            id: 'switch-1',
            kind: 'switch',
            label: '交换机 1',
            zoneKey: 'zone-1',
            cidr: '10.0.0.0/24',
            purpose: 'dmz',
            nat: {
              snatEnabled: true,
              dnatMappings: [
                { key: 'switch-1-dnat-1', targetHostId: 'ecs-1', externalPort: 22, internalPort: 22, protocol: 'tcp' },
              ],
            },
          },
          {
            id: 'switch-2',
            kind: 'switch',
            label: '交换机 2',
            zoneKey: 'zone-2',
            cidr: '192.168.0.0/24',
            purpose: 'internal',
            nat: {
              snatEnabled: false,
              dnatMappings: [
                { key: 'switch-2-dnat-1', targetHostId: 'ecs-2', externalPort: 22, internalPort: 22, protocol: 'tcp' },
              ],
            },
          },
        ],
        edges: [],
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(screen.getByRole('button', { name: '预览变更' }));

    expect(await screen.findByText(/DNAT 公网端口 22 重复/)).toBeTruthy();
    expect(saveRangeInstanceDraftMock).not.toHaveBeenCalled();
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
  });

  it('renders the topology tab with the shared flow canvas and editable property panel', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      nodeStatuses: {
        'host-1': 'Stopped',
      },
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [
          { id: 'router-1', kind: 'router', label: 'Router' },
          { id: 'switch-1', kind: 'switch', label: '交换机 1', cidr: '10.0.0.0/24' },
          {
            id: 'host-1',
            kind: 'ecs',
            data: { label: 'ECS 1' },
            imageName: 'ubuntu_22_04_x64_20G_alibase',
            nics: [
              {
                id: 'host-1-nic-1',
                switchId: 'switch-1',
                privateIp: '10.0.0.10',
                secondaryIps: [],
                securityGroupRules: [],
              },
            ],
          },
        ],
        edges: [
          { id: 'edge-1', fromNodeId: 'router-1', toNodeId: 'switch-1' },
          { id: 'edge-2', fromNodeId: 'switch-1', toNodeId: 'host-1' },
        ],
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    const topologyButton = await screen.findByRole('tab', { name: '拓扑结构' });
    fireEvent.mouseDown(topologyButton);
    await waitFor(() => expect(screen.getByTestId('topology-flow-workbench')).toBeTruthy());
    fireEvent.click(screen.getByText('ECS 1'));
    expect(screen.getByText('基础信息')).toBeTruthy();
    expect(screen.getByText('ECS')).toBeTruthy();
    expect(screen.getByLabelText('名称')).toBeTruthy();
    expect(screen.getByLabelText('主机名')).toBeTruthy();
    expect(screen.getByLabelText('镜像名')).toBeTruthy();
    expect(screen.getByLabelText('自定义密码')).toBeTruthy();
    expect(screen.getByText('网卡配置')).toBeTruthy();
    expect(screen.getByLabelText('CPU')).toBeTruthy();
    expect(screen.getByLabelText('内存')).toBeTruthy();
    expect(screen.getByLabelText('交换机标识 1')).toBeTruthy();
    expect(screen.getByLabelText('私网 IP 1')).toBeTruthy();
    expect(screen.getByLabelText('辅助 IP 1')).toBeTruthy();
    expect((screen.getByLabelText('名称') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect((screen.getByLabelText('主机名') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect((screen.getByLabelText('镜像名') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect((screen.getByLabelText('CPU') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect((screen.getByLabelText('内存') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect(screen.getByLabelText('交换机标识 1').matches(':disabled')).toBe(true);
    expect((screen.getByLabelText('私网 IP 1') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect((screen.getByLabelText('辅助 IP 1') as HTMLInputElement).matches(':disabled')).toBe(true);
  });

  it('masks runtime credentials, exposes the full value on hover, and copies the password', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [{ id: 'host-1', kind: 'ecs', data: { label: 'ECS 1' } }],
        edges: [],
      },
      runtimeCredentials: {
        'host-1': {
          username: 'root',
          password: 'ChangeMe123!',
        },
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('root / ******')).toBeTruthy();
    fireEvent.focus(screen.getByText('root / ******'));
    expect(await screen.findByRole('tooltip')).toHaveProperty('textContent', 'root / ChangeMe123!');

    fireEvent.click(screen.getByRole('button', { name: '复制密码' }));

    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('ChangeMe123!'));
    expect(screen.getByRole('button', { name: '复制密码' }).textContent).toBe('已复制');
  });

  it('shows only deployed credentials in the directory while a draft is pending', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      runtimeCredentials: {
        'host-1': {
          username: 'root',
          password: 'ChangeMe123!',
        },
      },
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [{ id: 'host-1', kind: 'ecs', data: { label: 'ECS 1' } }],
        edges: [],
      },
      draftTopologyGraph: {
        schemaVersion: '1',
        nodes: [
          {
            id: 'host-1',
            kind: 'ecs',
            account: 'draft-admin',
            password: 'DraftPass999!',
            data: { label: 'ECS 1' },
          },
        ],
        edges: [],
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('root / ******')).toBeTruthy();
    expect(screen.queryByText('draft-admin / ******')).toBeNull();
    fireEvent.focus(screen.getByText('root / ******'));
    expect(await screen.findByRole('tooltip')).toHaveProperty('textContent', 'root / ChangeMe123!');
  });

  it('saves and applies instance draft changes without client actor fields', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      draftRevision: 0,
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      nodeStatuses: {
        'host-1': 'Stopped',
      },
      runtimeTopologyGraph: createValidTopologyGraph(),
      runtimeScenarioTemplateSpec: {
        metadata: {
          name: 'checker',
          slug: 'checker',
          version: 'v1',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
        },
        topology: { vpcCidr: '10.0.0.0/16' },
      },
      runtimeCompiledProvisionSpec: { topology: { vpcCidr: '10.0.0.0/16' } },
    });
    saveRangeInstanceDraftMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      draftRevision: 1,
      draftTopologyGraph: createValidTopologyGraph(),
    });
    discardRangeInstanceDraftMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [{ id: 'host-1', kind: 'ecs', data: { label: 'checker' } }],
        edges: [],
      },
      draftTopologyGraph: null,
      draftScenarioTemplateSpec: null,
      draftCompiledProvisionSpec: null,
      draftUpdatedBy: null,
    });
    applyRangeInstanceDraftMock.mockResolvedValue({
      id: 'job-1',
      rangeInstanceId: 'range-1',
      jobType: 'update',
      status: 'pending',
      triggeredBy: 'admin',
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    await screen.findByRole('tab', { name: '拓扑结构' });
    fireEvent.mouseDown(screen.getByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(screen.getByRole('button', { name: 'checker' }));
    await waitFor(() => expect(screen.getByLabelText('CPU')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'flow commit positions' }));
    fireEvent.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() =>
      expect(saveRangeInstanceDraftMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'range-1',
        expect.objectContaining({
          draftTopologySpec: expect.any(Object),
          expectedDraftRevision: 0,
        }),
      ),
    );
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '预览变更' }));

    await waitFor(() => expect(saveRangeInstanceDraftMock).toHaveBeenCalledTimes(2));
    const confirmation = await screen.findByRole('dialog', { name: '确认应用变更' });
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole('button', { name: '确认应用变更' }));
    await waitFor(() =>
      expect(applyRangeInstanceDraftMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'range-1',
        1,
        'preview-token-1',
      ),
    );
  });

  it('saves a new private template while leaving the original template untouched', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateId: 'template-1',
      draftRevision: 0,
      sourceTemplateRevision: 12,
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      nodeStatuses: {
        'host-1': 'Stopped',
      },
      runtimeTopologyGraph: createValidTopologyGraph(),
      runtimeScenarioTemplateSpec: { metadata: { name: 'checker' }, topology: { vpcCidr: '10.0.0.0/16' } },
      runtimeCompiledProvisionSpec: { topology: { vpcCidr: '10.0.0.0/16' } },
    });
    saveRangeInstanceDraftMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      draftRevision: 1,
      sourceTemplateRevision: 12,
      draftTopologyGraph: createValidTopologyGraph(),
      draftScenarioTemplateSpec: {
        metadata: {
          name: 'checker',
          slug: 'checker',
          version: 'v1',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
        },
        topology: { vpcCidr: '10.0.0.0/16' },
      },
      draftCompiledProvisionSpec: { topology: { vpcCidr: '10.0.0.0/16' } },
    });
    syncRangeInstanceTemplateMock.mockResolvedValue({
      id: 'template-1',
      name: '浏览器验证模板',
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(screen.getByRole('button', { name: 'checker' }));
    fireEvent.click(screen.getByRole('button', { name: 'flow commit positions' }));
    fireEvent.click(screen.getByRole('button', { name: '另存为新拓扑' }));
    expect(screen.getByRole('dialog', { name: '另存为新拓扑' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('新拓扑名称'), { target: { value: '新拓扑' } });
    fireEvent.click(screen.getByRole('button', { name: '保存新拓扑' }));

    await waitFor(() => expect(saveRangeInstanceDraftMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(saveRangeInstanceAsTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001', 'dev-admin-token', 'range-1',
        { name: '新拓扑', description: '', expectedDraftRevision: 1 }, expect.any(String),
      ),
    );
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
    expect(syncRangeInstanceTemplateMock).not.toHaveBeenCalled();
  });

  it('does not apply a preview when cancelled or expired', async () => {
    const graph = createValidTopologyGraph();
    const detail = { id: 'range-1', status: 'running', draftRevision: 0, runtimeTopologyGraph: graph };
    fetchRangeInstanceDetailMock.mockResolvedValue(detail);
    saveRangeInstanceDraftMock.mockResolvedValue({ ...detail, draftRevision: 1, draftTopologyGraph: graph });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '拓扑结构' }));
    fireEvent.click(screen.getByRole('button', { name: '预览变更' }));
    let dialog = await screen.findByRole('dialog', { name: '确认应用变更' });
    expect(previewRangeInstanceDraftMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'range-1', 1);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
    previewRangeInstanceDraftMock.mockResolvedValue({
      id: 'preview-2', rangeInstanceId: 'range-1', kind: 'expected-topology-diff', expectedDraftRevision: 1,
      previewToken: 'expired', expiresAt: new Date(Date.now() - 1).toISOString(), sourceDigest: 'source-1',
      addedHosts: [], deletedHosts: [], ruleChanges: [{ nodeId: 'switch-1', name: 'DMZ', nodeKind: 'switch' }], resourceChanges: [],
    });
    fireEvent.click(screen.getByRole('button', { name: '预览变更' }));
    dialog = await screen.findByRole('dialog', { name: '确认应用变更' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认应用变更' }));
    expect(await screen.findByText('变更预览已过期，请重新预览。')).toBeTruthy();
    expect(applyRangeInstanceDraftMock).not.toHaveBeenCalled();
  });

  it('opens VNC inside an in-page modal when the node action returns a terminal URL', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      name: '攻防实例-一号',
      status: 'running',
      createdBy: 'admin',
      templateNameSnapshot: '浏览器验证模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [{ id: 'host-1', kind: 'ecs', data: { label: 'ECS 1' } }],
        edges: [],
      },
    });
    runRangeInstanceNodeActionMock.mockResolvedValue({
      status: 'accepted',
      action: 'open-vnc',
      webTerminalUrl: 'https://example.test/vnc',
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    const button = await screen.findByRole('button', { name: '打开 VNC' });
    fireEvent.click(button);

    const dialog = await screen.findByRole('dialog', { name: 'VNC 控制台 · ECS 1' });
    await waitFor(() =>
      expect(runRangeInstanceNodeActionMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'range-1',
        'host-1',
        'open-vnc',
        {},
      ),
    );
    await waitFor(() => {
      expect(dialog.querySelector('iframe')?.getAttribute('src')).toBe('https://example.test/vnc');
    });
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it.each(['accepted', 'rejected', 'renewed'] as const)('pack image confirmation retains feedback for %s and submits only once', async outcome => {
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', name: 'GitLab', status: 'running', createdBy: 'admin',
      runtimeTopologyGraph: { schemaVersion: '1', nodes: [{ id: 'host-1', kind: 'ecs', label: 'GitLab' }], edges: [] } });
    let finish!: (value: unknown) => void;
    let reject!: (error: Error) => void;
    runRangeInstanceNodeActionMock.mockReturnValue(new Promise((resolve, fail) => { finish = resolve; reject = fail; }));
    const view = render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);
    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '二次打包镜像' }));
    const dialog = screen.getByRole('dialog', { name: '二次打包镜像' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认打包' }));
    expect(within(dialog).getByRole('button', { name: '处理中...' })).toHaveProperty('disabled', true);
    if (outcome === 'renewed') {
      sessionState.token = 'renewed-token';
      view.rerender(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);
    }
    if (outcome === 'rejected') {
      await act(async () => reject(new AdminApiError(502, '阿里云明确拒绝：Forbidden.RAM', { packedImageArtifactId: 'rejected-original', submissionRejected: true })));
      expect((await within(dialog).findByRole('alert')).textContent).toContain('Forbidden.RAM');
      expect(within(dialog).getByRole('button', { name: '确认打包' })).toHaveProperty('disabled', false);
    } else {
      await act(async () => finish({ status: 'accepted', imageReady: false }));
      await screen.findByText(/镜像打包任务已提交/);
      expect(screen.queryByRole('dialog', { name: '二次打包镜像' })).toBeNull();
    }
    expect(runRangeInstanceNodeActionMock).toHaveBeenCalledTimes(1);
  });

  it('keeps history instances in read-only mode', async () => {
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-history',
      name: '历史实例',
      status: 'destroyed',
      createdBy: 'admin',
      templateNameSnapshot: '历史模板',
      createdAt: '2026-07-06T10:00:00.000Z',
      expiresAt: '2026-07-09T12:00:00.000Z',
      accessEntry: { publicIp: '47.1.1.1' },
      nodeStatuses: {
        'host-1': 'Stopped',
      },
      runtimeTopologyGraph: {
        schemaVersion: '1',
        nodes: [{ id: 'host-1', kind: 'ecs', data: { label: 'ECS 1' } }],
        edges: [],
      },
    });

    render(<RangeInstanceDetailScreen rangeId="range-history" apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('历史实例')).toBeTruthy();
    expect(screen.queryByText('详情模式')).toBeNull();
    expect(screen.queryByText('只读历史')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存草稿' })).toBeNull();
    expect(screen.queryByRole('button', { name: '预览变更' })).toBeNull();
    expect(screen.queryByRole('button', { name: '另存为新拓扑' })).toBeNull();
    expect(screen.queryByRole('button', { name: '关机' })).toBeNull();

    fireEvent.mouseDown(screen.getByRole('tab', { name: '拓扑结构' }));
    await waitFor(() => expect(screen.getByLabelText('名称')).toBeTruthy());
    expect((screen.getByLabelText('名称') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect(screen.getByLabelText('CPU').matches(':disabled')).toBe(true);
  });


  it('shows DNAT address and mapped ports only on its exact runtime node', async () => {
    const graph: { schemaVersion: string; nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> } = createValidTopologyGraph('入口节点');
    graph.nodes.push({ id: 'internal-switch', kind: 'switch', cidr: '172.16.50.0/24' });
    graph.nodes.push({ id: 'peer', kind: 'ecs', label: '内网节点', nics: [{ switchId: 'internal-switch', privateIp: '172.16.50.20', secondaryIps: ['172.16.50.21'] }] });
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({ id: 'range-1', status: 'running', accessEntry: { publicIp: '47.1.1.1' }, runtimeTopologyGraph: graph,
      runtimeCompiledProvisionSpec: { dnatEntries: [
        { hostKey: 'host-1', protocol: 'tcp', externalPort: 2222, internalPort: 22 },
        { hostKey: 'host-1', protocol: 'udp', externalPort: 8080, internalPort: 80 },
      ] }, resourceSummary: { dnatEntryIds: { 'dnat-host-1-tcp-2222': 'fwd-1', 'dnat-host-1-udp-8080': 'fwd-2' } },
    });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    const entry = (await screen.findByText('入口节点')).closest('tr')!;
    const peer = screen.getByText('内网节点').closest('tr')!;
    expect(entry.textContent).toContain('47.1.1.1');
    expect(entry.textContent).toContain('TCP 2222 → 22');
    expect(entry.textContent).toContain('UDP 8080 → 80');
    expect(entry.textContent).toContain('10.0.10.10');
    expect(peer.textContent).not.toContain('172.16.50.0/24');
    expect(peer.textContent).not.toContain('47.1.1.1');
    expect(peer.textContent).toContain('172.16.50.20');
    expect(peer.textContent).toContain('172.16.50.21');
  });

  it('does not reuse a previous administrator cache when the same account loses its role', async () => {
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValueOnce({ id: 'range-1', status: 'running', runtimeTopologyGraph: createValidTopologyGraph('管理员节点') })
      .mockReturnValue(new Promise(() => {}));
    const { rerender } = render(<AdminScreenCacheProvider><RangeInstanceDetailScreen rangeId="range-1" /></AdminScreenCacheProvider>);
    await screen.findByText('管理员节点');
    sessionState.profile = { ...sessionState.profile, role: 'user' };
    rerender(<AdminScreenCacheProvider><RangeInstanceDetailScreen rangeId="range-1" /></AdminScreenCacheProvider>);
    expect(screen.queryByText('管理员节点')).toBeNull();
    expect(screen.getByRole('status', { name: '正在加载实例详情' })).toBeTruthy();
    await waitFor(() => expect(fetchRangeInstanceDetailMock).toHaveBeenCalledTimes(2));
  });

  it('shows recovery guidance and retries a failed creation from the detail page', async () => {
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      status: 'create_failed',
      name: '恢复靶场',
      runtimeTopologyGraph: createValidTopologyGraph('host'),
      errorSummary: 'Aliyun RunInstances request failed with status 400 (InvalidParameter.Password)',
      recoverySummary: {
        category: 'capacity',
        severity: 'warning',
        canRetry: true,
        summary: '当前可用区没有匹配的可售实例规格',
        suggestions: ['切换可用区或调整实例规格偏好后再重试。'],
      },
    });
    triggerRangeActionMock.mockResolvedValue({ id: 'job-retry-1', jobType: 'retry', status: 'pending' });
    fetchProvisionJobDetailMock.mockResolvedValue({ job: { id: 'job-retry-1', jobType: 'retry', status: 'pending' }, steps: [] });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('实例恢复 · 云容量')).toBeTruthy();
    expect(screen.getByText('当前可用区没有匹配的可售实例规格')).toBeTruthy();
    expect(screen.getByText('切换可用区或调整实例规格偏好后再重试。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试创建' }));
    await waitFor(() =>
      expect(triggerRangeActionMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'range-1', 'retry', expect.any(String)),
    );
    expect(await screen.findByText(/任务已提交|正在执行/)).toBeTruthy();
  });

  it.each([
    ['create_failed', 'retry', '重试创建', 'running'],
    ['create_failed', 'destroy', '回收资源', 'destroyed'],
    ['destroy_failed', 'retry', '重试回收', 'destroyed'],
  ])('tracks a lost %s/%s response without resubmitting', async (status, trigger, label, terminalStatus) => {
    const original = { id: 'range-1', name: '响应丢失靶场', status, runtimeTopologyGraph: createValidTopologyGraph('host') };
    const terminal = { ...original, status: terminalStatus, lastJobId: 'job-recovery' };
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValueOnce(original).mockResolvedValue(terminal);
    triggerRangeActionMock.mockRejectedValue(new Error('recovery response lost'));
    fetchRangeRecoveryStatusMock.mockResolvedValue({ state: 'accepted', jobId: 'job-recovery' });
    fetchProvisionJobDetailMock.mockResolvedValue({ job: { id: 'job-recovery', jobType: trigger, status: 'succeeded' }, steps: [] });
    render(<RangeInstanceDetailScreen rangeId="range-1" />);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    if (trigger === 'destroy' || status === 'destroy_failed') {
      fireEvent.click(await screen.findByRole('button', { name: trigger === 'destroy' ? '确认回收' : '确认重试' }));
    }

    expect(await screen.findByText('任务已完成，实例状态已更新。')).toBeTruthy();
    expect(fetchProvisionJobDetailMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'job-recovery');
    expect(triggerRangeActionMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it('confirms before reclaiming a failed creation and cancels safely', async () => {
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      status: 'create_failed',
      name: '恢复靶场',
      runtimeTopologyGraph: createValidTopologyGraph('host'),
      recoverySummary: { category: 'quota', severity: 'warning', canRetry: true, summary: '配额不足', suggestions: ['申请配额后重试。'] },
    });
    triggerRangeActionMock.mockResolvedValue({ id: 'job-destroy-1', jobType: 'destroy', status: 'pending' });
    fetchProvisionJobDetailMock.mockResolvedValue({ job: { id: 'job-destroy-1', jobType: 'destroy', status: 'pending' }, steps: [] });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    fireEvent.click(await screen.findByRole('button', { name: '回收资源' }));
    expect(triggerRangeActionMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认回收' })).toBeNull();
    expect(triggerRangeActionMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '回收资源' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认回收' }));
    await waitFor(() =>
      expect(triggerRangeActionMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'range-1', 'destroy', expect.any(String)),
    );
  });

  it('offers a reclaim retry for destroy_failed instances behind a confirmation', async () => {
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      status: 'destroy_failed',
      name: '回收失败靶场',
      runtimeTopologyGraph: createValidTopologyGraph('host'),
      recoverySummary: { category: 'unknown', severity: 'critical', canRetry: true, summary: '暂无可解析失败分类', suggestions: ['建议进入任务详情查看完整时间线后再决定是否重试。'] },
    });
    triggerRangeActionMock.mockResolvedValue({ id: 'job-retry-2', jobType: 'retry', status: 'pending' });
    fetchProvisionJobDetailMock.mockResolvedValue({ job: { id: 'job-retry-2', jobType: 'retry', status: 'pending' }, steps: [] });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    fireEvent.click(await screen.findByRole('button', { name: '重试回收' }));
    expect(triggerRangeActionMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认重试' }));
    await waitFor(() =>
      expect(triggerRangeActionMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'range-1', 'retry', expect.any(String)),
    );
  });

  it('keeps recovery actions disabled in a read-only workspace', async () => {
    workspaceState.workspace = { id: 'legacy', provider: 'alibaba_cloud', isReadOnly: true, capabilities: { provisioning: true, rangeProvisioning: true } };
    fetchRangeInstanceDetailMock.mockReset();
    fetchRangeInstanceDetailMock.mockResolvedValue({
      id: 'range-1',
      status: 'create_failed',
      name: '只读恢复靶场',
      runtimeTopologyGraph: createValidTopologyGraph('host'),
      recoverySummary: { category: 'credentials', severity: 'warning', canRetry: true, summary: '凭据失效', suggestions: [] },
    });

    render(<RangeInstanceDetailScreen rangeId="range-1" apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('实例恢复 · 凭据/权限')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试创建' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '回收资源' }).hasAttribute('disabled')).toBe(true);
  });

});
