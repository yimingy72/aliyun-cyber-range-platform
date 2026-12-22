// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateAdminSessionForLogout, writeAdminSession } from '../../../lib/admin-auth-storage';
import { AdminPageCache } from '../admin-page-cache';
import { setCloudWorkspaceSelection, workspaceStorageKey } from '../../../lib/cloud-workspace-selection';
import type { AdminProfile, RangeTemplate, RangeTemplateTopologySaveInput } from '../../../lib/admin-types';
import type { TopologyFlowCanvas } from './topology-flow-canvas';

const editorQueryState = vi.hoisted(() => ({ value: '' }));
const workspaceState = vi.hoisted(() => ({ value: null as any }));
const editorSessionState = vi.hoisted(() => ({ profile: { id: 'template-author-fixture', username: 'author', role: 'admin' } as AdminProfile }));
vi.mock('../cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState.value }));

type TopologyFlowCanvasMockProps = React.ComponentProps<typeof TopologyFlowCanvas>;

function TopologyFlowCanvasMock({
  mode,
  edges,
  nodes,
  regions = [],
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
  viewport,
}: TopologyFlowCanvasMockProps) {
  const [pendingNodeId, setPendingNodeId] = React.useState<string | null>(null);
  const [shouldReplaySelection, setShouldReplaySelection] = React.useState(false);

  React.useEffect(() => {
    if (shouldReplaySelection && nodes.length > 0) {
      onSelectionChange({ nodeIds: [nodes[0]!.id], edgeIds: [] });
    }
  }, [nodes, onSelectionChange, shouldReplaySelection]);

  function selectNode(nodeId: string) {
    if (pendingNodeId) {
      onConnect({ source: pendingNodeId, target: nodeId });
      setPendingNodeId(null);
    } else {
      setPendingNodeId(nodeId);
    }

    onSelectionChange({ nodeIds: [nodeId], edgeIds: [] });
    onNodeActivate(nodeId);
  }

  function readNodeAccessibleName(node: (typeof nodes)[number]) {
    if (node.kind === 'router') {
      return `${node.label} VPC 根节点`;
    }

    if (node.kind === 'switch') {
      return `${node.label} ${node.cidr}`;
    }

    if (node.kind === 'container') {
      return `${node.label} ${node.fixedIp || ''}`;
    }

    return `${node.label} ${node.privateIp || node.nics?.[0]?.privateIp || node.networkInterfaces[0]?.privateIp || ''}`;
  }

  return (
    <section data-testid="topology-flow-canvas" data-mode={mode} data-viewport={JSON.stringify(viewport)} data-regions={JSON.stringify(regions)}>
      <button onClick={() => onAddNode('router')} type="button">路由器 router</button>
      <button onClick={() => onAddNode('switch')} type="button">交换机 switch</button>
      <button onClick={() => onAddNode('ecs')} type="button">虚拟主机 virtual client</button>
      <button
        onClick={() => {
          const source = nodes.find((node) => node.kind === 'switch');
          const target = nodes.find((node) => node.kind === 'ecs');

          if (source && target) {
            onConnect({ source: source.id, target: target.id });
          }
        }}
        type="button"
      >
        flow connect valid
      </button>
      <button
        onClick={() => {
          const source = nodes.find((node) => node.kind === 'router');
          const target = nodes.find((node) => node.kind === 'switch');

          if (source && target) {
            onConnect({ source: source.id, target: target.id });
          }
        }}
        type="button"
      >
        flow connect router switch
      </button>
      <button
        onClick={() => {
          const node = nodes.find((candidate) => candidate.kind === 'ecs');

          if (node) {
            onConnect({ source: node.id, target: node.id });
          }
        }}
        type="button"
      >
        flow connect invalid
      </button>
      <button onClick={onDeleteSelection} type="button">flow delete selection</button>
      <button
        onClick={() =>
          onPositionsCommit(nodes.map((node, index) => ({
            id: node.id,
            position: { x: 180 + index * 120, y: 220 + index * 80 },
          })))
        }
        type="button"
      >
        flow commit positions
      </button>
      <button onClick={() => onViewportCommit({ x: -80, y: 40, zoom: 1.2 })} type="button">
        flow commit viewport
      </button>
      <button onClick={() => onLayoutAll()} type="button">flow layout all</button>
      <button onClick={onUndo} type="button">flow undo</button>
      <button onClick={onRedo} type="button">flow redo</button>
      <button onClick={() => onPositionsCommit(nodes.map(node => ({ id: node.id, position: {
        x: (node.position?.x ?? 0) + 48, y: (node.position?.y ?? 0) + 32,
      } })), regions.map(region => region.kind === 'manual' ? { ...region, x: region.x + 48, y: region.y + 32 } : region))} type="button">
        flow move manual region
      </button>
      <button
        onClick={() => {
          setPendingNodeId(null);
          onSelectionChange({ nodeIds: [], edgeIds: [] });
        }}
        type="button"
      >
        flow clear selection
      </button>
      <button
        onClick={() => onSelectionChange({ nodeIds: nodes.slice(0, 2).map((node) => node.id), edgeIds: [] })}
        type="button"
      >
        flow select multiple nodes
      </button>
      <button onClick={() => setShouldReplaySelection(true)} type="button">
        flow replay selection
      </button>
      {nodes.map((node) => (
        <button
          aria-label={readNodeAccessibleName(node)}
          data-world-x={node.position?.x}
          data-world-y={node.position?.y}
          key={node.id}
          onClick={() => selectNode(node.id)}
          onContextMenu={(event) => {
            event.preventDefault();
            setPendingNodeId(null);
            onSelectionChange({ nodeIds: [node.id], edgeIds: [] });
          }}
          style={node.position ? { left: node.position.x, top: node.position.y } : undefined}
          type="button"
        >
          {readNodeAccessibleName(node)}
        </button>
      ))}
      {edges.map((edge) => (
        <button
          aria-label={`选择连线 ${edge.id}`}
          data-testid={`topology-flow-edge-${edge.id}`}
          key={edge.id}
          onClick={() => onSelectionChange({ nodeIds: [], edgeIds: [edge.id] })}
          type="button"
        >
          {edge.label ?? `${edge.fromNodeId} -> ${edge.toNodeId}`}
        </button>
      ))}
    </section>
  );
}

const {
  fetchRangeTemplatesMock,
  fetchRangeTemplateByIdMock,
  createRangeTemplateMock,
  validateAndSaveRangeTemplateMock,
  shareRangeTemplateMock,
  fetchPlatformImagesMock,
  fetchPublicImageCatalogScopeMock,
  fetchCustomImageCatalogScopeMock,
  fetchInstanceTypeAvailabilityMock,
  fetchOpenStackFlavorsMock,
  fetchOpenStackContainerImagesMock,
  replaceMock,
  pushMock,
} = vi.hoisted(() => ({
  fetchRangeTemplatesMock: vi.fn(),
  fetchRangeTemplateByIdMock: vi.fn(),
  createRangeTemplateMock: vi.fn(),
  validateAndSaveRangeTemplateMock: vi.fn(),
  shareRangeTemplateMock: vi.fn(),
  fetchPlatformImagesMock: vi.fn(),
  fetchPublicImageCatalogScopeMock: vi.fn(),
  fetchCustomImageCatalogScopeMock: vi.fn(),
  fetchInstanceTypeAvailabilityMock: vi.fn(),
  fetchOpenStackFlavorsMock: vi.fn(),
  fetchOpenStackContainerImagesMock: vi.fn(),
  replaceMock: vi.fn(),
  pushMock: vi.fn(),
}));

vi.mock('../../../lib/admin-api', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/admin-api')>('../../../lib/admin-api');

  return {
    ...actual,
    fetchRangeTemplates: fetchRangeTemplatesMock,
    fetchRangeTemplateById: fetchRangeTemplateByIdMock,
    createRangeTemplate: createRangeTemplateMock,
    validateAndSaveRangeTemplate: validateAndSaveRangeTemplateMock,
    shareRangeTemplate: shareRangeTemplateMock,
    fetchPlatformImages: fetchPlatformImagesMock,
    fetchPublicImageCatalogScope: fetchPublicImageCatalogScopeMock,
    fetchCustomImageCatalogScope: fetchCustomImageCatalogScopeMock,
    fetchInstanceTypeAvailability: fetchInstanceTypeAvailabilityMock,
    fetchOpenStackFlavors: fetchOpenStackFlavorsMock,
    fetchOpenStackContainerImages: fetchOpenStackContainerImagesMock,
  };
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(editorQueryState.value),
  useRouter: () => ({
    replace: replaceMock,
    push: pushMock,
  }),
}));
vi.mock('./topology-flow-canvas', () => ({
  TopologyFlowCanvas: TopologyFlowCanvasMock,
}));
import { AdminApiError } from '../../../lib/admin-api';
import type { TemplateNode } from '../../../lib/scenario-graph';
import { buildScenarioTemplateSpecFromTopologyGraph } from '../../../lib/topology-graph-to-scenario-template';
import { TemplateEditorScreen } from './template-editor-screen';
import { TemplatePropertyPanel } from './template-property-panel';

function emptyTopology(schemaVersion = '2.0.0') {
  return { schemaVersion, nodes: [], edges: [] };
}

function templateFixture(overrides: Partial<RangeTemplate> = {}): RangeTemplate {
  return {
    id: 'template-1',
    name: '企业攻防靶场',
    slug: 'enterprise-range',
    status: 'published',
    revision: 1,
    canManage: true,
    topologyGraph: emptyTopology(),
    ...overrides,
  };
}

function selectAdminOption(controlName: string, optionName: string) {
  fireEvent.click(screen.getByRole('combobox', { name: controlName }));
  fireEvent.click(screen.getByRole('option', { name: optionName }));
}

function addDnatEntry(targetHostName = 'ECS 1', mappingIndex = 1) {
  fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
  fireEvent.click(screen.getByRole('button', { name: '添加 DNAT 规则' }));
  selectAdminOption(`DNAT 目标主机 ${mappingIndex}`, targetHostName);
}

function addRouterConnection() {
  fireEvent.click(screen.getByRole('button', { name: '路由器 router' }));
  fireEvent.click(screen.getByRole('button', { name: 'flow connect router switch' }));
}

vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({
    isReady: true,
    token: 'dev-admin-token',
    profile: editorSessionState.profile,
    logout: () => undefined,
  }),
}));

function buildUpdatedTemplateResponse(
  { topologyGraph, topologySpec, scenarioTemplateSpec, compiledProvisionSpec, compiledSpec }: Omit<RangeTemplateTopologySaveInput, 'expectedRevision'>,
  overrides: Partial<RangeTemplate> = {},
) {
  return templateFixture({
    status: 'private',
    visibility: 'private',
    revision: 4,
    topologyGraph,
    topologySpec,
    scenarioTemplateSpec,
    compiledProvisionSpec,
    compiledSpec,
    ...overrides,
  });
}

beforeEach(() => {
  editorQueryState.value = '';
  pushMock.mockReset();
  editorSessionState.profile = { id: 'template-author-fixture', username: 'author', role: 'admin' };
  workspaceState.value = null;
  setCloudWorkspaceSelection('template-author-fixture', null);
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  });
  fetchRangeTemplatesMock.mockResolvedValue([]);
  fetchRangeTemplateByIdMock.mockResolvedValue(null);
  validateAndSaveRangeTemplateMock.mockImplementation(
    async (_apiBaseUrl: string, _token: string, _id: string, payload: RangeTemplateTopologySaveInput) =>
      buildUpdatedTemplateResponse(payload),
  );
  fetchPlatformImagesMock.mockResolvedValue({
    items: [
      {
        id: 'platform-image-1',
        displayName: 'Ubuntu 24.04 LTS',
        imageId: 'ubuntu_24_04_x64_20G_alibase',
        provider: 'alibaba_cloud',
        accountUid: null,
        accountScopeKey: 'public:cn-hangzhou',
        regionId: 'cn-hangzhou',
        sourceScope: 'public',
        sourceSnapshotId: 'snapshot-public-1',
        enabled: true,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
      },
    ],
  });
  fetchPublicImageCatalogScopeMock.mockResolvedValue({
    snapshots: [],
    catalogItems: [
      {
        id: 'catalog-image-public-1',
        displayName: 'Ubuntu 24.04 LTS',
        imageId: 'ubuntu_24_04_x64_20G_alibase',
        provider: 'alibaba_cloud',
        scope: 'public',
        accountUid: null,
        regionId: 'cn-hangzhou',
        enabled: true,
        sourceSnapshotId: 'snapshot-public-1',
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
      },
    ],
  });
  fetchCustomImageCatalogScopeMock.mockResolvedValue({
    snapshots: [],
    catalogItems: [],
  });
  fetchInstanceTypeAvailabilityMock.mockResolvedValue({
    cpu: 1,
    memory: 2,
    regionId: 'cn-hangzhou',
    zoneId: 'cn-hangzhou-h',
    exactAvailable: true,
    matches: [
      {
        instanceTypeId: 'ecs.c7.large',
        cpu: 1,
        memoryGiB: 2,
        family: 'ecs.c7',
        generation: 'ecs-7',
        architecture: 'X86',
      },
    ],
    warning: null,
  });
});

afterEach(() => {
  cleanup();
  window.localStorage?.clear?.();
  fetchRangeTemplatesMock.mockReset();
  fetchRangeTemplateByIdMock.mockReset();
  validateAndSaveRangeTemplateMock.mockReset();
  createRangeTemplateMock.mockReset();
  shareRangeTemplateMock.mockReset();
  replaceMock.mockReset();
  fetchPlatformImagesMock.mockReset();
  fetchPublicImageCatalogScopeMock.mockReset();
  fetchCustomImageCatalogScopeMock.mockReset();
  fetchInstanceTypeAvailabilityMock.mockReset();
});

describe('TemplateEditorScreen', () => {
  it('keeps a same-owner server denial read-only through every canvas mutation callback', async () => {
    render(<TemplateEditorScreen template={{ id: 'denied-owner', slug: 'denied-owner', name: '撤写后的拓扑', ownerUserId: editorSessionState.profile.id, canManage: false, status: 'published', revision: 1, topologyGraph: { nodes: [], edges: [] } }} />);
    expect((await screen.findByTestId('topology-flow-canvas')).getAttribute('data-mode')).toBe('readonly');
    expect(screen.getByText('只读')).toBeTruthy();
    for (const name of ['路由器 router', '交换机 switch', '虚拟主机 virtual client', 'flow delete selection', 'flow commit positions', 'flow layout all', 'flow undo', 'flow redo']) fireEvent.click(screen.getByRole('button', { name }));
    expect(screen.queryByRole('button', { name: /VPC 根节点/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '检测与保存' })).toBeNull();
    expect(screen.queryByRole('button', { name: '发布到平台' })).toBeNull();
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
    expect(shareRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('loads only public images and returns to the original filtered page for a scoped public reader', async () => {
    editorSessionState.profile = { id: 'template-author-fixture', username: 'reader', role: 'admin', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.image.read'] }] };
    const listReturn = '/admin/scenarios?view=platform&search=公开&author=原作者&page=2';
    editorQueryState.value = new URLSearchParams({ listReturnTo: listReturn }).toString();
    render(<TemplateEditorScreen template={{ id: 'public-owned', slug: 'public-owned', ownerUserId: editorSessionState.profile.id, canManage: true, status: 'published', revision: 1, topologyGraph: { nodes: [], edges: [] } }} />);
    await waitFor(() => expect(fetchPlatformImagesMock).toHaveBeenCalledTimes(1));
    expect(fetchPlatformImagesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'platform');
    expect(screen.getByTestId('topology-flow-canvas').getAttribute('data-mode')).toBe('readonly');
    fireEvent.click(screen.getByRole('button', { name: '路由器 router' }));
    expect(screen.queryByRole('button', { name: /VPC 根节点/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回编排中心' }));
    expect(pushMock).toHaveBeenCalledWith(listReturn);
    expect(fetchInstanceTypeAvailabilityMock).not.toHaveBeenCalled();
  });

  it('drops edit access immediately when scoped write is revoked on an owned topology', async () => {
    editorSessionState.profile = { id: 'template-author-fixture', username: 'author', role: 'admin', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.image.read', 'range.template.write', 'range.template.publish', 'range.image.private.read'] }] };
    const template = { id: 'owned-before-revoke', slug: 'owned-before-revoke', ownerUserId: editorSessionState.profile.id, canManage: true, status: 'published' as const, revision: 1, topologyGraph: { nodes: [], edges: [] } };
    const view = render(<TemplateEditorScreen template={template} />);
    expect(screen.getByTestId('topology-flow-canvas').getAttribute('data-mode')).toBe('edit');
    expect(screen.getByRole('button', { name: '发布到平台' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '路由器 router' }));
    expect(screen.getByRole('button', { name: /VPC 根节点/ })).toBeTruthy();
    editorSessionState.profile = { ...editorSessionState.profile, permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read', 'range.image.read'] }] };
    view.rerender(<TemplateEditorScreen template={{ ...template, canManage: false }} />);
    expect(screen.getByTestId('topology-flow-canvas').getAttribute('data-mode')).toBe('readonly');
    expect(screen.queryByRole('button', { name: /VPC 根节点/ })).toBeNull();
    expect(screen.queryByRole('button', { name: '发布到平台' })).toBeNull();
  });

  it('asks before returning to the workbench with unsaved topology changes', async () => {
    editorQueryState.value = 'returnTo=%2Fadmin%2Fworkbench%3FinstanceView%3Dcurrent';
    render(<TemplateEditorScreen template={{ id: 'home-draft', canManage: true, name: '工作台拓扑', slug: 'home-draft', revision: 1, status: 'private', topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] } }} />);
    fireEvent.click(screen.getByRole('button', { name: '路由器 router' }));
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/workbench?instanceView=current'));
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('returns directly after a viewport-only change', async () => {
    editorQueryState.value = 'returnTo=%2Fadmin%2Fworkbench';
    render(<TemplateEditorScreen template={{ id: 'home-viewport', canManage: true, name: '视图拓扑', slug: 'home-viewport', revision: 1, status: 'private', topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] } }} />);
    fireEvent.click(screen.getByRole('button', { name: 'flow commit viewport' }));
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(pushMock).toHaveBeenCalledWith('/admin/workbench');
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
  });

  it('restores DNS configuration from a saved template and blocks stale NIC targets before API validation', async () => {
    render(<TemplateEditorScreen template={{
      id: 'template-dns', canManage: true, name: '域场景', slug: 'domain-range', revision: 1, status: 'private',
      topologyGraph: { schemaVersion: '2.0.0', nodes: [{
        id: 'member', kind: 'ecs', label: 'Windows 成员', imageId: 'windows-image',
        platformImageAssetId: 'windows-asset', imageName: 'Windows Server',
        privateIp: '10.0.50.20', nics: [{ id: 'member-primary', switchId: '', privateIp: '10.0.50.20', secondaryIps: [], securityGroupRules: [] }],
        dns: { servers: ['10.0.50.10'], nicIds: ['deleted-nic'], domain: 'lab.example' },
      }], edges: [] },
    }} />);
    fireEvent.click(await screen.findByRole('button', { name: /Windows 成员/ }));
    expect((await screen.findByLabelText('DNS 服务器') as HTMLTextAreaElement).value).toBe('10.0.50.10');
    expect((screen.getByLabelText('DNS 验证域名') as HTMLInputElement).value).toBe('lab.example');
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    expect(await screen.findByText(/Windows 成员：DNS 作用网卡已不存在，请重新选择/)).toBeTruthy();
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('loads platform image assets and the current user\'s own image assets for ecs image options', async () => {
    fetchPlatformImagesMock.mockResolvedValue({
        items: [
                {
                  id: 'my-image-1',
                  displayName: '我的渗透靶机',
                  imageId: 'm-bp1c97oenzc22sbr1e7s',
                  provider: 'alibaba_cloud',
                  accountUid: null,
                  accountScopeKey: 'public:cn-hangzhou',
                  regionId: 'cn-hangzhou',
                  sourceScope: 'custom',
                  sourceSnapshotId: 'snapshot-custom-1',
                  enabled: true,
                  createdAt: '2026-07-03T00:00:00.000Z',
                  updatedAt: '2026-07-03T00:00:00.000Z',
                },
                {
                  id: 'platform-image-1',
                  displayName: 'Ubuntu 24.04 LTS',
                  imageId: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd',
                  provider: 'alibaba_cloud',
                  accountUid: null,
                  accountScopeKey: 'public:cn-hangzhou',
                  regionId: 'cn-hangzhou',
                  sourceScope: 'public',
                  sourceSnapshotId: 'snapshot-public-1',
                  enabled: true,
                  createdAt: '2026-07-03T00:00:00.000Z',
                  updatedAt: '2026-07-03T00:00:00.000Z',
                },
              ],
    });

    render(<TemplateEditorScreen template={templateFixture()} />);

    await waitFor(() => {
      expect(fetchPlatformImagesMock).toHaveBeenCalledTimes(1);
      expect(fetchPlatformImagesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'selectable');
    });
    expect(fetchPublicImageCatalogScopeMock).not.toHaveBeenCalled();
    expect(fetchCustomImageCatalogScopeMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    const imageCombobox = await screen.findByRole('combobox', { name: '镜像名' });
    expect(imageCombobox).toBeTruthy();
    fireEvent.change(imageCombobox, { target: { value: '我的渗透靶机' } });
    expect(await screen.findByRole('option', { name: '我的渗透靶机' })).toBeTruthy();
  });

  it('starts a new ECS without an image and blocks topology validation until an image is selected', async () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    expect((await screen.findByRole('combobox', { name: '镜像名' }) as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    expect(await screen.findByText(/ECS 1 请选择镜像/)).toBeTruthy();
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('uses per-kind naming, keeps router singleton, and assigns the new default switch cidr sequence', async () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '路由器 router' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '路由器 router' })[0]!);

    expect(screen.getByRole('button', { name: /ECS 1/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /ECS 2/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /交换机 1/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /交换机 2/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /交换机 3/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Router VPC 根节点/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Router 2/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    expect(screen.queryByText('子网信息配置')).toBeNull();
    expect((await screen.findByLabelText('CIDR 第一段') as HTMLInputElement).value).toBe('10');
    expect((screen.getByLabelText('CIDR 第二段') as HTMLInputElement).value).toBe('0');
    expect((screen.getByLabelText('CIDR 第三段') as HTMLInputElement).value).toBe('0');
    expect((screen.getByLabelText('CIDR 前缀') as HTMLInputElement).value).toBe('24');

    fireEvent.click(screen.getByRole('button', { name: /交换机 2/ }));
    expect((screen.getByLabelText('CIDR 第一段') as HTMLInputElement).value).toBe('192');
    expect((screen.getByLabelText('CIDR 第二段') as HTMLInputElement).value).toBe('168');
    expect((screen.getByLabelText('CIDR 第三段') as HTMLInputElement).value).toBe('0');
    expect((screen.getByLabelText('CIDR 前缀') as HTMLInputElement).value).toBe('24');

    fireEvent.click(screen.getByRole('button', { name: /交换机 3/ }));
    expect((screen.getByLabelText('CIDR 第一段') as HTMLInputElement).value).toBe('172');
    expect((screen.getByLabelText('CIDR 第二段') as HTMLInputElement).value).toBe('16');
    expect((screen.getByLabelText('CIDR 第三段') as HTMLInputElement).value).toBe('0');
    expect((screen.getByLabelText('CIDR 前缀') as HTMLInputElement).value).toBe('24');

    fireEvent.change(screen.getByLabelText('CIDR 前缀'), { target: { value: '32' } });
    expect((screen.getByLabelText('CIDR 前缀') as HTMLInputElement).value).toBe('29');

    fireEvent.change(screen.getByLabelText('CIDR 前缀'), { target: { value: '16' } });
    expect((screen.getByLabelText('CIDR 前缀') as HTMLInputElement).value).toBe('17');
  });

  it('shows an inline warning when the selected ecs cpu-memory combination has no exact x86 postpaid match', async () => {
    fetchInstanceTypeAvailabilityMock.mockResolvedValueOnce({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: false,
      matches: [],
      warning: '当前默认可用区 cn-hangzhou-h 没有精确匹配 2C2G 的 X86 按量付费实例规格。',
    });

    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    await waitFor(() =>
      expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        2,
        2,
        undefined,
      ),
    );

    expect(
      await screen.findByText('当前默认可用区 cn-hangzhou-h 没有精确匹配 2C2G 的 X86 按量付费实例规格。'),
    ).toBeTruthy();
  });

  it('keeps a non-preset imported specification and explains exact matching at launch', async () => {
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 1, memory: 2, regionId: 'cn-test', zoneId: 'test-zone',
      exactAvailable: false, matches: [], warning: '平台单实例执行器不支持 1C2G 规格。',
    });
    render(<TemplateEditorScreen template={templateFixture({ name: 'Imported scene', slug: 'imported', cloudProvider: 'alibaba_cloud', status: 'private' })} />);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(screen.getByLabelText('CPU'), { target: { value: '1' } });
    await screen.findByText('创建编排时将按原始 CPU、内存和网卡数量精确匹配可售机型。');
    expect((screen.getByLabelText('CPU') as HTMLInputElement).value).toBe('1');
    expect(screen.queryByText('平台单实例执行器不支持 1C2G 规格。')).toBeNull();
  });

  it('rechecks instance type availability when ecs cpu-memory fields change', async () => {
    fetchInstanceTypeAvailabilityMock
      .mockResolvedValueOnce({
        cpu: 2,
        memory: 2,
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
        exactAvailable: true,
        matches: [],
        warning: null,
      })
      .mockResolvedValueOnce({
        cpu: 2,
        memory: 4,
        regionId: 'cn-hangzhou',
        zoneId: 'cn-hangzhou-h',
        exactAvailable: true,
        matches: [
          {
            instanceTypeId: 'ecs.g7.xlarge',
            cpu: 2,
            memoryGiB: 4,
            family: 'ecs.g7',
            generation: 'ecs-7',
            architecture: 'X86',
          },
        ],
        warning: null,
      });

    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText('内存'), {
      target: { value: '4' },
    });

    await waitFor(() =>
      expect(fetchInstanceTypeAvailabilityMock).toHaveBeenNthCalledWith(
        2,
        'http://localhost:3001',
        'dev-admin-token',
        2,
        4,
        undefined,
      ),
    );
  });

  it('creates ecs without default ip and only accepts nic ip values inside the selected switch cidr', () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    const privateIpInput = screen.getByLabelText('私网 IP 1') as HTMLInputElement;
    expect(privateIpInput.value).toBe('');

    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(privateIpInput, { target: { value: '192.168.1.10' } });
    expect(privateIpInput.value).toBe('192.168.1.10');
    expect(screen.getByText('私网 IP 不在 10.0.0.0/24 网段内')).toBeTruthy();

    fireEvent.change(privateIpInput, { target: { value: '10.0.8.10' } });
    expect(privateIpInput.value).toBe('10.0.8.10');
  });

  it('creates a persisted edge in online orchestration mode and saves it with the topology graph', async () => {
    render(<TemplateEditorScreen template={templateFixture({ topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    expect(screen.getByTestId('topology-flow-edge-edge-switch-2-ecs-1')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('主机名'), { target: { value: 'edge-host-2' } });
    fireEvent.change(screen.getByLabelText('镜像名'), { target: { value: 'Ubuntu 24.04 LTS' } });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.12' } });
    fireEvent.change(screen.getByLabelText('自定义密码'), { target: { value: 'Valid123!' } });
    addDnatEntry();
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => {
      expect(validateAndSaveRangeTemplateMock).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1);
    });

    expect(validateAndSaveRangeTemplateMock).toHaveBeenLastCalledWith(
      'http://localhost:3001',
      'dev-admin-token',
      'template-1',
      expect.objectContaining({
        topologyGraph: expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({
              id: 'ecs-1',
              zoneKey: 'zone-1',
            }),
          ]),
          edges: expect.arrayContaining([
            expect.objectContaining({
              fromNodeId: 'switch-2',
              toNodeId: 'ecs-1',
            }),
          ]),
        }),
        scenarioTemplateSpec: expect.any(Object),
        compiledProvisionSpec: expect.any(Object),
        compiledSpec: expect.any(Object),
      }),
    );
    expect(validateAndSaveRangeTemplateMock.mock.lastCall?.[3]).toEqual(
      expect.objectContaining({
        scenarioTemplateSpec: expect.objectContaining({
          hosts: expect.arrayContaining([
            expect.objectContaining({
              key: 'ecs-1',
              accountPreset: expect.objectContaining({
                password: 'Valid123!',
              }),
            }),
          ]),
        }),
      }),
    );
  });

  it('maps a valid ecs custom password into scenarioTemplateSpec accountPreset.password', () => {
    const scenarioTemplateSpec = buildScenarioTemplateSpecFromTopologyGraph({
      metadata: {
        name: '企业攻防靶场',
        slug: 'enterprise-range',
        version: 'v1.1.0',
        cloudProvider: 'alibaba_cloud',
        iacType: 'opentofu',
      },
      topologyGraph: {
        schemaVersion: '2.0.0',
        edges: [],
        nodes: [
          {
            id: 'switch-1',
            kind: 'switch',
            label: '交换机 1',
            zoneKey: 'core',
            cidr: '10.0.0.0/24',
            purpose: 'business-zone',
            description: '',
            aclRules: [],
            nat: {
              snatEnabled: false,
              dnatMappings: [],
            },
          },
          {
            id: 'ecs-1',
            kind: 'ecs',
            label: 'ECS 1',
            instanceName: 'ECS 1',
            hostName: 'ecs-1',
            zoneKey: 'core',
            role: 'host',
            privateIp: '10.0.0.21',
            customPassword: 'Valid123!',
            exposePublic: false,
            image: 'ubuntu_22_04_x64_20G_alibase',
            imageName: 'ubuntu_22_04_x64_20G_alibase',
            imageId: 'ubuntu_22_04_x64_20G_alibase',
            cpu: 1,
            memory: 2,
            description: '',
            bootPriority: 1,
            bootWaitSeconds: 0,
            dnatMappings: [],
            networkInterfaces: [{ zoneKey: 'core', privateIp: '10.0.0.21' }],
            portGroups: [],
            nics: [
              {
                id: 'ecs-1-nic-1',
                switchId: 'switch-1',
                privateIp: '10.0.0.21',
                secondaryIps: [],
                securityGroupRules: [],
              },
            ],
            initScript: '',
            imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase' },
            instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
          },
        ] as const,
      },
      defaults: {
        vpcCidr: '10.0.0.0/16',
      },
    });

    expect(scenarioTemplateSpec.hosts).toEqual([
      expect.objectContaining({
        key: 'ecs-1',
        accountPreset: expect.objectContaining({
          password: 'Valid123!',
        }),
      }),
    ]);
  });

  it('blocks saving when ecs custom password is invalid and surfaces the shared validation message', async () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    fireEvent.change(screen.getByLabelText('主机名'), { target: { value: 'password-host-2' } });
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.22' } });
    fireEvent.change(screen.getByLabelText('自定义密码'), { target: { value: 'abcdefgh' } });

    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    await waitFor(() => {
      expect(
        screen.getByText(
          'ECS 1 自定义密码不合法：Password must include at least three of uppercase, lowercase, number, and special character.',
        ),
      ).toBeTruthy();
    });

    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('deletes the selected node and removes its related persisted edges', () => {
    render(<TemplateEditorScreen template={templateFixture({ topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    expect(screen.getByTestId('topology-flow-edge-edge-switch-1-ecs-2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }));

    expect(screen.queryByRole('button', { name: /ECS 1/ })).toBeNull();
    expect(screen.queryByTestId('topology-flow-edge-edge-switch-1-ecs-2')).toBeNull();
  });

  it('deletes a selected edge through the delete action', () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    const edge = screen.getByTestId('topology-flow-edge-edge-switch-1-ecs-2');
    fireEvent.click(edge);
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }));

    expect(screen.queryByTestId('topology-flow-edge-edge-switch-1-ecs-2')).toBeNull();
  });

  it('clears the ecs nic switch binding when deleting a selected switch-to-ecs edge', () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    const edge = screen.getByTestId('topology-flow-edge-edge-switch-1-ecs-2');
    fireEvent.click(edge);
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }));

    expect(screen.queryByTestId('topology-flow-edge-edge-switch-1-ecs-2')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    expect(screen.getByRole('combobox', { name: '交换机标识 1' }).textContent).toContain('未连接交换机');
  });

  it('clears invalid nic and dnat references when deleting a node', async () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    selectAdminOption('交换机标识 1', '交换机 1');

    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));
    fireEvent.click(screen.getByRole('button', { name: '添加 DNAT 规则' }));
    selectAdminOption('DNAT 目标主机 1', 'ECS 1');

    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }));
    fireEvent.click(screen.getByRole('button', { name: /交换机 1/ }));

    expect(screen.getByText('暂无 DNAT 规则')).toBeTruthy();
  });

  it('rejects invalid links outside router -> switch and switch -> ecs in online orchestration mode', () => {
    render(<TemplateEditorScreen template={templateFixture({ topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '路由器 router' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);

    fireEvent.click(screen.getByRole('button', { name: /Router/ }));
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));

    expect(screen.getByText('仅允许 路由器 -> 交换机 或 交换机 -> 主机 / 容器 连线')).toBeTruthy();
    expect(screen.queryByTestId('topology-flow-edge-edge-switch-1-ecs-2')).toBeNull();
  });

  it('saves a pure private topology without DNAT or unintended NAT resources', async () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(await screen.findByLabelText('镜像名'), {
      target: { value: 'Ubuntu 24.04 LTS' },
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.13' } });

    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));
    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]![3];
    expect(payload.compiledProvisionSpec).toMatchObject({ natGateways: [], eips: [], snatEntries: [], dnatEntries: [], hosts: [expect.objectContaining({ exposePublic: false })] });
  });

  it('saves mappings to multiple hosts through one shared DNAT EIP', async () => {
    render(<TemplateEditorScreen template={templateFixture()} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();

    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(await screen.findByLabelText('镜像名'), {
      target: { value: 'Ubuntu 24.04 LTS' },
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.13' } });

    fireEvent.click(screen.getByRole('button', { name: /ECS 2/ }));
    fireEvent.change(await screen.findByLabelText('镜像名'), {
      target: { value: 'Ubuntu 24.04 LTS' },
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.14' } });

    addDnatEntry('ECS 1', 1);
    addDnatEntry('ECS 2', 2);
    fireEvent.change(screen.getByLabelText('DNAT 公网端口 2'), { target: { value: '8081' } });
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));
    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]![3];
    expect(payload.compiledProvisionSpec.dnatEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ hostKey: 'ecs-1', backendPrivateIp: '10.0.0.13', externalPort: 8080 }),
      expect.objectContaining({ hostKey: 'ecs-2', backendPrivateIp: '10.0.0.14', externalPort: 8081 }),
    ]));
    expect(payload.compiledProvisionSpec.eips).toEqual([expect.objectContaining({ key: 'eip-dnat-shared' })]);
  });

  it('validates and saves one exact compiled topology payload with its revision', async () => {
    validateAndSaveRangeTemplateMock.mockClear();
    validateAndSaveRangeTemplateMock.mockResolvedValue({
      id: 'template-1',
      name: '企业攻防靶场',
      slug: 'enterprise-range',
      status: 'private',
      visibility: 'private',
      revision: 4,
      topologyGraph: { schemaVersion: '1.0.0', nodes: [], edges: [] },
    });

    render(<TemplateEditorScreen template={templateFixture({ revision: 3, status: 'private', topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(await screen.findByLabelText('镜像名'), {
      target: { value: 'Ubuntu 24.04 LTS' },
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    fireEvent.change(screen.getByLabelText('主机名'), { target: { value: 'edge-host-1' } });
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.13' } });
    addDnatEntry();
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    await waitFor(() => {
      expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1);
    });
    expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledWith(
      'http://localhost:3001',
      'dev-admin-token',
      'template-1',
      expect.objectContaining({
        expectedRevision: 3,
        topologyGraph: expect.any(Object),
        topologySpec: expect.any(Object),
        compiledSpec: expect.any(Object),
      }),
    );

    const latestPayload = validateAndSaveRangeTemplateMock.mock.calls[0]?.[3];
    expect(latestPayload?.compiledSpec).toBeTruthy();
    expect(latestPayload?.scenarioTemplateSpec).toBeTruthy();
    expect(latestPayload?.compiledProvisionSpec).toBeTruthy();
    expect(latestPayload?.compiledSpec).not.toHaveProperty('topologySpec');
    expect(latestPayload?.compiledSpec?.resources[0]).toEqual(expect.objectContaining({
      id: 'ecs-1',
      type: 'host',
      provider: 'alibaba_cloud',
      config: expect.objectContaining({
        dnatMappings: [],
        label: 'ECS 1',
        zoneKey: 'zone-1',
        role: 'host',
        privateIp: '10.0.0.13',
        exposePublic: true,
        image: 'Ubuntu 24.04 LTS',
        imageId: 'ubuntu_24_04_x64_20G_alibase',
        imageName: 'Ubuntu 24.04 LTS',
        instanceName: 'ECS 1',
        hostName: 'edge-host-1',
        cpu: 2,
        memory: 2,
        instanceType: 'ecs.e-c1m1.large',
        networkInterfaces: [
          expect.objectContaining({
            zoneKey: 'core',
            privateIp: '',
          }),
        ],
        nics: [
          expect.objectContaining({
            switchId: 'switch-2',
            privateIp: '10.0.0.13',
          }),
        ],
        portGroups: [],
        initScript: '',
        imageStrategy: {
          mode: 'fixed',
          imageId: 'ubuntu_24_04_x64_20G_alibase',
        },
        instanceTypeStrategy: {
          mode: 'prefer-list',
          preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'],
        },
      }),
    }));
    expect(latestPayload?.scenarioTemplateSpec).toEqual(
      expect.objectContaining({
        schemaVersion: '1.0.0',
        topology: expect.objectContaining({
          vpcCidr: '10.0.0.0/16',
          entryHostKey: 'ecs-1',
        }),
        hosts: expect.arrayContaining([
          expect.objectContaining({
            key: 'ecs-1',
            name: 'edge-host-1',
            zoneKey: 'zone-1',
            primaryPrivateIp: '10.0.0.13',
          }),
        ]),
        runtimePreferences: expect.objectContaining({
          instanceTypePolicies: [
            expect.objectContaining({
              key: 'ecs-1-instance-type-policy',
              mode: 'prefer-list',
              preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'],
            }),
          ],
        }),
      }),
    );
    expect(latestPayload?.compiledProvisionSpec).toEqual(
      expect.objectContaining({
        schemaVersion: '1.0.0',
        topology: expect.objectContaining({
          vpcCidr: '10.0.0.0/16',
          entryHostKey: 'ecs-1',
        }),
        hosts: expect.arrayContaining([
          expect.objectContaining({
            key: 'ecs-1',
            name: 'edge-host-1',
            zoneKey: 'zone-1',
            primaryPrivateIp: '10.0.0.13',
          }),
        ]),
        runtimeSelections: expect.objectContaining({
          instanceTypePolicies: expect.objectContaining({
            'ecs-1-instance-type-policy': expect.objectContaining({
              mode: 'prefer-list',
              preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'],
            }),
          }),
        }),
      }),
    );
    expect(screen.getByText('拓扑检测通过，已保存')).toBeTruthy();
  });

  it.each(['alibaba_cloud', 'tencent_cloud'] as const)('creates a new %s topology only after the complete local canvas passes detection', async provider => {
    if (provider === 'tencent_cloud') {
      writeAdminSession({ token: 'dev-admin-token', profile: { id: 'template-author-fixture', username: 'fixture-author', role: 'admin' } });
      setCloudWorkspaceSelection('template-author-fixture', 'tencent-workspace');
      workspaceState.value = { workspace: { id: 'tencent-workspace', provider, isReadOnly: false, capabilities: { provisioning: true } } };
      fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'platform-image-1', provider, accountUid: '100001', regionId: 'ap-shanghai', imageId: 'img-tencent-fixture',
        displayName: 'Ubuntu 24.04 LTS', enabled: true, tags: [], architecture: 'x86_64', minimumSystemDiskSize: 80 }] });
      fetchInstanceTypeAvailabilityMock.mockImplementation(async (_url, _token, cpu, memory) => ({ cpu, memory, regionId: 'ap-shanghai', zoneId: 'ap-shanghai-1', exactAvailable: true, warning: null,
        matches: [{ instanceTypeId: 'S5.MEDIUM2', cpu, memoryGiB: memory, family: 'S5', generation: 'S5', architecture: 'X86_64' }] }));
    }
    const draftKey = workspaceStorageKey('template-editor:new-template');
    window.sessionStorage.setItem(
      draftKey,
      JSON.stringify({
        name: '新建攻防拓扑',
        description: '首次检测通过后创建',
      }),
    );
    createRangeTemplateMock.mockResolvedValue({
      id: 'template-created',
      name: '新建攻防拓扑',
      description: '首次检测通过后创建',
      slug: 'new-range-created',
      status: 'private',
      visibility: 'private',
      revision: 1,
      topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] },
    });

    render(<TemplateEditorScreen templateId="new" />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(await screen.findByLabelText('镜像名'), {
      target: { value: 'Ubuntu 24.04 LTS' },
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    fireEvent.change(screen.getByLabelText('主机名'), { target: { value: 'new-edge-host' } });
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.13' } });
    addDnatEntry();
    if (provider === 'tencent_cloud') fireEvent.click(screen.getByLabelText('允许访问互联网（SNAT）'));
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    await waitFor(() => {
      expect(createRangeTemplateMock).toHaveBeenCalledTimes(1);
    });
    expect(createRangeTemplateMock).toHaveBeenCalledWith(
      'http://localhost:3001',
      'dev-admin-token',
      expect.objectContaining({
        name: '新建攻防拓扑',
        description: '首次检测通过后创建',
        topologyGraph: expect.any(Object),
        topologySpec: expect.any(Object),
        scenarioTemplateSpec: expect.any(Object),
        compiledProvisionSpec: expect.any(Object),
        compiledSpec: expect.any(Object),
      }),
    );
    expect(createRangeTemplateMock.mock.calls[0]?.[2]).not.toHaveProperty('expectedRevision');
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
    const createdPayload = createRangeTemplateMock.mock.calls[0]?.[2];
    expect(createdPayload.scenarioTemplateSpec.metadata.cloudProvider).toBe(provider);
    expect(createdPayload.compiledProvisionSpec.identity.cloudProvider).toBe(provider);
    expect(createdPayload.compiledSpec.resources.every((resource: { provider: string }) => resource.provider === provider)).toBe(true);
    if (provider === 'tencent_cloud') expect(JSON.stringify(createdPayload.scenarioTemplateSpec.runtimePreferences.instanceTypePolicies)).not.toContain('ecs.');
    expect(window.sessionStorage.getItem(draftKey)).toBeNull();
    expect(replaceMock).toHaveBeenCalledWith('/admin/scenarios/template-created');
  });

  it('rejects duplicate nic private ips on the same switch during topology detection', async () => {
    validateAndSaveRangeTemplateMock.mockClear();

    render(
      <TemplateEditorScreen
        template={templateFixture({
          topologyGraph: {
            schemaVersion: '2.0.0',
            nodes: [
              {
                id: 'switch-1',
                kind: 'switch',
                label: '交换机 1',
                position: { x: 360, y: 180 },
                zoneKey: 'zone-1',
                cidr: '10.0.0.0/16',
                purpose: 'business-zone',
                description: '',
                aclRules: [],
                nat: {
                  snatEnabled: false,
                  dnatMappings: [],
                },
              },
              {
                id: 'ecs-1',
                kind: 'ecs',
                label: 'ECS 1',
                position: { x: 620, y: 180 },
                instanceName: 'ECS 1',
                hostName: 'ecs-1',
                zoneKey: 'core',
                role: 'entry',
                privateIp: '',
                exposePublic: true,
                image: 'ubuntu_22_04_x64_20G_alibase',
                platformImageAssetId: 'platform-image-1',
                imageName: 'ubuntu_22_04_x64_20G_alibase',
                imageId: 'ubuntu_22_04_x64_20G_alibase',
                cpu: 1,
                memory: 2,
                description: '',
                bootPriority: 1,
                bootWaitSeconds: 0,
                dnatMappings: [],
                networkInterfaces: [{ zoneKey: 'core', privateIp: '' }],
                portGroups: [],
                nics: [
                  {
                    id: 'ecs-1-nic-1',
                    switchId: 'switch-1',
                    privateIp: '10.0.0.4',
                    secondaryIps: [],
                    securityGroupRules: [],
                  },
                ],
                initScript: '',
                imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase' },
                instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
              },
              {
                id: 'ecs-2',
                kind: 'ecs',
                label: 'ECS 2',
                position: { x: 620, y: 300 },
                instanceName: 'ECS 2',
                hostName: 'ecs-2',
                zoneKey: 'core',
                role: 'host',
                privateIp: '',
                exposePublic: false,
                image: 'ubuntu_22_04_x64_20G_alibase',
                platformImageAssetId: 'platform-image-1',
                imageName: 'ubuntu_22_04_x64_20G_alibase',
                imageId: 'ubuntu_22_04_x64_20G_alibase',
                cpu: 1,
                memory: 2,
                description: '',
                bootPriority: 2,
                bootWaitSeconds: 0,
                dnatMappings: [],
                networkInterfaces: [{ zoneKey: 'core', privateIp: '' }],
                portGroups: [],
                nics: [
                  {
                    id: 'ecs-2-nic-1',
                    switchId: 'switch-1',
                    privateIp: '10.0.0.4',
                    secondaryIps: [],
                    securityGroupRules: [],
                  },
                ],
                initScript: '',
                imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase' },
                instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
              },
            ],
            edges: [],
          },
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));

    await waitFor(() => {
      expect(
        screen.getByText(/拓扑检测未通过：交换机 1 中存在重复 IP：10\.0\.0\.4/),
      ).toBeTruthy();
    });
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
  });

  it('updates node positions in the local topology state after the flow canvas commits a drag batch', () => {
    render(<TemplateEditorScreen template={templateFixture({ topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'flow commit positions' }));

    expect(screen.getByRole('button', { name: /ECS 1/ }).getAttribute('style')).toContain('left: 180px');
    expect(screen.getByRole('button', { name: /ECS 1/ }).getAttribute('style')).toContain('top: 220px');
  });

  it('publishes the saved private topology to the platform', async () => {
    shareRangeTemplateMock.mockResolvedValue({
      id: 'template-1',
      name: '企业攻防靶场',
      slug: 'enterprise-range',
      status: 'published',
      visibility: 'platform',
      revision: 5,
      topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] },
    });

    render(<TemplateEditorScreen template={templateFixture({ topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(screen.getByLabelText('主机名'), { target: { value: 'edge-host-publish' } });
    fireEvent.change(screen.getByLabelText('镜像名'), { target: { value: 'Ubuntu 24.04 LTS' } });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.13' } });
    addDnatEntry();
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => {
      expect(validateAndSaveRangeTemplateMock).toHaveBeenCalled();
    });
    fireEvent.click(screen.getAllByRole('button', { name: '发布到平台' })[0]!);

    await waitFor(() => {
      expect(shareRangeTemplateMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'template-1',
        { expectedRevision: 4 },
      );
    });

    expect(screen.getByText('拓扑已发布到平台。')).toBeTruthy();
    expect(screen.getByText('已发布')).toBeTruthy();
  });

  const savedTopologyFixture = {
    id: 'saved-template', canManage: true, name: '已保存拓扑', slug: 'saved-topology', revision: 7,
    status: 'private' as const,
    topologyGraph: {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
        { id: 'switch', kind: 'switch', label: '业务交换机', zoneKey: 'business', cidr: '10.0.0.0/24', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
        { id: 'host', kind: 'ecs', label: '业务主机', zoneKey: 'business', privateIp: '10.0.0.10',
          platformImageAssetId: 'platform-image-1', image: 'Ubuntu 24.04 LTS', imageName: 'Ubuntu 24.04 LTS', imageId: 'ubuntu_24_04_x64_20G_alibase', cpu: 2, memory: 4,
          nics: [{ id: 'primary', switchId: 'switch', privateIp: '10.0.0.10', secondaryIps: [], securityGroupRules: [] }],
          initScript: 'echo keep-user-task', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' }, instanceTypeStrategy: { mode: 'auto' } },
      ],
      edges: [
        { id: 'router-switch', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' },
        { id: 'switch-host', fromNodeId: 'switch', toNodeId: 'host', relationType: 'manual' },
      ],
    },
  };

  it('shows structured publish precheck errors when publishing fails', async () => {
    shareRangeTemplateMock.mockRejectedValue(
      new AdminApiError(400, '编排发布失败', {
        message: [
          'Missing switch resource for network zone: office',
          'Compiled public entry host must expose public access: dmz-entry',
        ],
      }),
    );

    render(<TemplateEditorScreen template={templateFixture({ topologyGraph: emptyTopology('1.0.0') })} />);

    fireEvent.click(screen.getAllByRole('button', { name: '虚拟主机 virtual client' })[0]!);
    fireEvent.click(screen.getAllByRole('button', { name: '交换机 switch' })[0]!);
    addRouterConnection();
    fireEvent.click(screen.getByRole('button', { name: /ECS 1/ }));
    fireEvent.change(screen.getByLabelText('主机名'), { target: { value: 'edge-host-fail' } });
    fireEvent.change(screen.getByLabelText('镜像名'), { target: { value: 'Ubuntu 24.04 LTS' } });
    fireEvent.click(await screen.findByRole('option', { name: 'Ubuntu 24.04 LTS' }));
    selectAdminOption('交换机标识 1', '交换机 1');
    fireEvent.change(screen.getByLabelText('私网 IP 1'), { target: { value: '10.0.0.13' } });
    addDnatEntry();
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => {
      expect(validateAndSaveRangeTemplateMock).toHaveBeenCalled();
    });
    fireEvent.click(screen.getAllByRole('button', { name: '发布到平台' })[0]!);

    await waitFor(() => {
      expect(screen.getByText(/编排发布失败：Missing switch resource for network zone: office；Compiled public entry host must expose public access: dmz-entry/)).toBeTruthy();
    });
  });
});

it.each(['missing host', 'unattached NIC'])('checks every DNAT mapping and rejects a later mapping with %s', async (invalidTarget) => {
  const mapped = { key: 'valid-first', targetHostId: 'host', externalPort: 8080, internalPort: 80, protocol: 'tcp' };
  const invalid = { key: 'invalid-later', targetHostId: invalidTarget === 'missing host' ? 'missing-host' : 'host', externalPort: 8081, internalPort: 80, protocol: 'tcp' };
  const nodes = [
    { id: 'router', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
    { id: 'switch-a', kind: 'switch', label: 'A', zoneKey: 'a', cidr: '10.0.0.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: invalidTarget === 'missing host' ? [mapped, invalid] : [mapped] } },
    { id: 'switch-b', kind: 'switch', label: 'B', zoneKey: 'b', cidr: '10.0.1.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: invalidTarget === 'unattached NIC' ? [invalid] : [] } },
    { id: 'host', kind: 'ecs', label: 'Host', zoneKey: 'a', role: 'host', privateIp: '10.0.0.10', exposePublic: false, platformImageAssetId: 'platform-image-1', image: 'Ubuntu 24.04 LTS', imageName: 'Ubuntu 24.04 LTS', imageId: 'ubuntu_24_04_x64_20G_alibase', cpu: 1, memory: 2, dnatMappings: [], networkInterfaces: [], portGroups: [], nics: [{ id: 'primary', switchId: 'switch-a', privateIp: '10.0.0.10', secondaryIps: [], securityGroupRules: [] }], initScript: '', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' }, instanceTypeStrategy: { mode: 'auto' } },
  ];
  render(<TemplateEditorScreen template={{ id: 'target-validation', canManage: true, name: 'Targets', slug: 'targets', revision: 1, status: 'private', topologyGraph: { schemaVersion: '2.0.0', nodes, edges: [
    { id: 'router-a', fromNodeId: 'router', toNodeId: 'switch-a', relationType: 'manual' },
    { id: 'router-b', fromNodeId: 'router', toNodeId: 'switch-b', relationType: 'manual' },
    { id: 'a-host', fromNodeId: 'switch-a', toNodeId: 'host', relationType: 'manual' },
  ] } }} />);
  fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
  const error = invalidTarget === 'missing host' ? 'DNAT 目标 ECS 不存在：missing-host' : 'DNAT 目标 ECS 未连接到交换机：invalid-later';
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain(error));
  expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
});

it.each([80, 8081])('surfaces the Alibaba compiler DNAT backend constraint before saving when the second internal port is %s', async (internalPort) => {
  const nodes = [
    { id: 'router', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
    { id: 'switch-a', kind: 'switch', label: 'A', zoneKey: 'a', cidr: '10.0.0.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: [
      { key: 'first-entry', targetHostId: 'host', externalPort: 8080, internalPort: 80, protocol: 'tcp' },
      { key: 'second-entry', targetHostId: 'host', externalPort: 8081, internalPort, protocol: 'tcp' },
    ] } },
    { id: 'host', kind: 'ecs', label: 'Host', zoneKey: 'a', role: 'host', privateIp: '10.0.0.10', exposePublic: false,
      platformImageAssetId: 'platform-image-1', image: 'Ubuntu 24.04 LTS', imageName: 'Ubuntu 24.04 LTS', imageId: 'ubuntu_24_04_x64_20G_alibase', cpu: 1, memory: 2,
      dnatMappings: [], networkInterfaces: [], portGroups: [], nics: [{ id: 'primary', switchId: 'switch-a', privateIp: '10.0.0.10', secondaryIps: [], securityGroupRules: [] }],
      initScript: '', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' }, instanceTypeStrategy: { mode: 'auto' } },
  ];
  render(<TemplateEditorScreen template={{ id: 'backend-uniqueness', canManage: true, name: 'Backend uniqueness', slug: 'backend-uniqueness', revision: 1, status: 'private', topologyGraph: {
    schemaVersion: '2.0.0', nodes, edges: [
      { id: 'router-a', fromNodeId: 'router', toNodeId: 'switch-a', relationType: 'manual' },
      { id: 'a-host', fromNodeId: 'switch-a', toNodeId: 'host', relationType: 'manual' },
    ],
  } }} />);
  fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
  if (internalPort === 80) {
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('阿里云 DNAT 后端协议、IP 和端口重复：tcp:10.0.0.10:80（first-entry、second-entry）'));
    expect(validateAndSaveRangeTemplateMock).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));
    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]![3];
    expect(payload.compiledProvisionSpec.dnatEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ externalPort: 8080, internalPort: 80 }), expect.objectContaining({ externalPort: 8081, internalPort: 8081 }),
    ]));
  }
});


function userFlowTemplate(id = 'new', name = 'Draft A') {
  return {
    id, name, slug: 'user-flow', canManage: true, draftId: name, status: 'private' as const, visibility: 'private' as const, revision: 1,
    topologyGraph: {
      schemaVersion: '2.0.0',
      nodes: [
        { id: 'router', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
        { id: 'switch', kind: 'switch', label: 'Switch', zoneKey: 'dmz', cidr: '10.0.10.0/24', purpose: 'dmz', aclRules: [],
          nat: { snatEnabled: true, dnatMappings: [{ key: 'ssh', targetHostId: 'host', protocol: 'tcp', externalPort: 22, internalPort: 22 }] } },
        { id: 'host', kind: 'ecs', label: 'Host', hostName: 'fixture', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.10.10',
          cpu: 2, memory: 2, exposePublic: true, image: 'Ubuntu 24.04 LTS', imageName: 'Ubuntu 24.04 LTS',
          imageId: 'ubuntu_24_04_x64_20G_alibase', platformImageAssetId: 'platform-image-1',
          imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' },
          instanceTypeStrategy: { mode: 'auto' }, initScript: '', portGroups: [], networkInterfaces: [], dnatMappings: [],
          nics: [{ id: 'nic', switchId: 'switch', zoneKey: 'dmz', privateIp: '10.0.10.10', secondaryIps: [], securityGroupRules: [] }] },
      ],
      edges: [{ id: 'router-switch', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' },
        { id: 'switch-host', fromNodeId: 'switch', toNodeId: 'host', relationType: 'manual' }],
    },
  };
}

describe('template user-flow regressions', () => {

  it.each(['unmount', 'workspace', 'identity', 'logout'] as const)(
    'audit-ui: ignores a delayed new-template response after %s', async change => {
      const originalProfile = editorSessionState.profile;
      writeAdminSession({ token: 'dev-admin-token', profile: originalProfile });
      setCloudWorkspaceSelection(originalProfile.id, 'space-a');
      workspaceState.value = { workspace: { id: 'space-a', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true } } };
      let resolveSave!: (value: unknown) => void;
      createRangeTemplateMock.mockReturnValue(new Promise(resolve => { resolveSave = resolve; }));
      const child = <TemplateEditorScreen templateId="new" template={userFlowTemplate()} />;
      const view = render(child);
      fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
      await waitFor(() => expect(createRangeTemplateMock).toHaveBeenCalledTimes(1));
      if (change === 'unmount') view.unmount();
      if (change === 'workspace') {
        setCloudWorkspaceSelection(originalProfile.id, 'space-b');
        workspaceState.value = { workspace: { ...workspaceState.value.workspace, id: 'space-b' } };
      }
      if (change === 'identity') {
        editorSessionState.profile = { ...originalProfile, id: 'other-author' };
        writeAdminSession({ token: 'other-token', profile: editorSessionState.profile });
        setCloudWorkspaceSelection(editorSessionState.profile.id, 'space-a');
      }
      if (change === 'logout') {
        invalidateAdminSessionForLogout();
        writeAdminSession({ token: 'new-login-token', profile: originalProfile });
      }
      if (change !== 'unmount') view.rerender(<TemplateEditorScreen templateId="new" template={userFlowTemplate()} />);
      const currentDraftKey = workspaceStorageKey('template-editor:new-template');
      window.sessionStorage.setItem(currentDraftKey, '{"draftId":"current","name":"Current draft"}');
      const currentCacheKey = workspaceStorageKey('template-editor:topology-cache:saved-a:4');
      const payload = createRangeTemplateMock.mock.calls[0]![2];
      await act(async () => resolveSave(buildUpdatedTemplateResponse(payload, { id: 'saved-a' })));
      expect(window.sessionStorage.getItem(currentDraftKey)).toContain('Current draft');
      expect(window.localStorage.getItem(currentCacheKey)).toBeNull();
      expect(replaceMock).not.toHaveBeenCalled();
      expect(screen.queryByText('拓扑检测通过，已保存')).toBeNull();
      if (change !== 'unmount') expect(screen.getByRole('button', { name: '检测与保存' }).hasAttribute('disabled')).toBe(false);
    },
  );

  it('preserves selected OpenStack Flavor with different CPU/memory on save and never injects ecs.* types', async () => {
    writeAdminSession({ token: 'dev-admin-token', profile: editorSessionState.profile });
    setCloudWorkspaceSelection(editorSessionState.profile.id, 'os-space-1');
    workspaceState.value = {
      workspace: {
        id: 'os-space-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'os-ctx-1',
        contexts: [{ id: 'os-ctx-1', regionId: 'RegionOne', provider: 'openstack', status: 'ready' }],
        capabilities: { provisioning: true, containerTopology: true },
      },
    };
    fetchOpenStackFlavorsMock.mockResolvedValue([
      { id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 2048, disk: 40 },
      { id: 'flv-2', name: 'm1.large', vcpus: 8, ram: 16384, disk: 100 },
    ]);
    fetchOpenStackContainerImagesMock.mockResolvedValue({ registryUrl: 'registry.local', items: [] });

    const osTemplate: RangeTemplate = {
      ...templateFixture({
        id: 'os-tpl-flv',
        revision: 1,
        status: 'private',
        topologyGraph: {
          schemaVersion: '2.0.0',
          nodes: [
            { id: 'router-1', kind: 'router', label: '核心路由器', routeRole: 'root', egressType: 'internet', bindEip: true, position: { x: 40, y: 100 } },
            { id: 'sw-1', kind: 'switch', label: '业务子网', zoneKey: 'zone-1', cidr: '10.0.1.0/24', purpose: 'business-zone', position: { x: 180, y: 100 } },
            {
              id: 'ecs-1',
              kind: 'ecs',
              label: '靶机 1',
              zoneKey: 'zone-1',
              role: 'host',
              privateIp: '10.0.1.10',
              exposePublic: false,
              image: 'Ubuntu 24.04 LTS',
              imageId: 'ubuntu_24_04_x64_20G_alibase',
              platformImageAssetId: 'platform-image-1',
              cpu: 2,
              memory: 2,
              dnatMappings: [],
              networkInterfaces: [{ zoneKey: 'zone-1', privateIp: '10.0.1.10' }],
              portGroups: [],
              nics: [{ id: 'nic-1', switchId: 'sw-1', privateIp: '10.0.1.10', secondaryIps: [], securityGroupRules: [] }],
              initScript: '',
              imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' },
              instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] },
              position: { x: 320, y: 100 },
            },
          ],
          edges: [
            { id: 'e-0', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
            { id: 'e-1', fromNodeId: 'sw-1', toNodeId: 'ecs-1', relationType: 'manual' },
          ],
        },
      }),
      cloudProvider: 'openstack',
    };

    render(<TemplateEditorScreen template={osTemplate} />);
    await waitFor(() => expect(fetchOpenStackFlavorsMock).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: /靶机 1/ }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'OpenStack 规格' })).toBeTruthy());
    selectAdminOption('OpenStack 规格', 'm1.large · 8 vCPU / 16 GiB');

    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));

    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]?.[3];
    const savedHost = (payload?.topologyGraph as { nodes: Array<Record<string, unknown>> })?.nodes.find(n => n.id === 'ecs-1');
    expect(savedHost?.instanceType).toBe('m1.large');
    expect(savedHost?.instanceTypeStrategy).toEqual({ mode: 'fixed', instanceType: 'm1.large' });
    expect(JSON.stringify(payload)).not.toContain('ecs.');
  });

  it('allows pure-container OpenStack topology and container DNAT mapping during validation and save', async () => {
    writeAdminSession({ token: 'dev-admin-token', profile: editorSessionState.profile });
    setCloudWorkspaceSelection(editorSessionState.profile.id, 'os-space-1');
    workspaceState.value = {
      workspace: {
        id: 'os-space-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'os-ctx-1',
        contexts: [{ id: 'os-ctx-1', regionId: 'RegionOne', provider: 'openstack', status: 'ready' }],
        capabilities: { provisioning: true, containerTopology: true },
      },
    };
    fetchOpenStackFlavorsMock.mockResolvedValue([]);
    fetchOpenStackContainerImagesMock.mockResolvedValue({ registryUrl: 'registry.local', items: [] });

    const pureCtrTemplate: RangeTemplate = {
      ...templateFixture({
        id: 'os-tpl-ctr',
        revision: 1,
        status: 'private',
        topologyGraph: {
          schemaVersion: '2.0.0',
          nodes: [
            { id: 'router-1', kind: 'router', label: '核心路由器', routeRole: 'root', egressType: 'internet', bindEip: true, position: { x: 40, y: 100 } },
            {
              id: 'sw-1',
              kind: 'switch',
              label: '容器子网',
              zoneKey: 'zone-1',
              cidr: '10.0.2.0/24',
              purpose: 'business-zone',
              nat: {
                snatEnabled: true,
                dnatMappings: [{ key: 'dnat-ctr', targetHostId: 'ctr-1', externalPort: 8080, internalPort: 80, protocol: 'tcp' }],
              },
              position: { x: 180, y: 100 },
            },
            {
              id: 'ctr-1',
              kind: 'container',
              label: 'DVWA 容器',
              image: 'registry.local/labs/dvwa:2.4',
              zoneKey: 'zone-1',
              switchId: 'sw-1',
              fixedIp: '10.0.2.20',
              ports: [{ containerPort: 80, protocol: 'tcp' }],
              env: { FLAG: 'flag{ok}' },
              command: ['/bin/sh', '-c', 'apache2-foreground'],
              entrypoint: ['/docker-entrypoint.sh'],
              cpuLimit: 1,
              memoryLimitMb: 512,
              diskQuotaGb: 10,
              position: { x: 320, y: 100 },
            },
          ],
          edges: [
            { id: 'e-0', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
            { id: 'e-1', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
          ],
        },
      }),
      cloudProvider: 'openstack',
    };

    render(<TemplateEditorScreen template={pureCtrTemplate} />);
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));

    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]?.[3];
    const savedCtr = (payload?.topologyGraph as { nodes: Array<Record<string, unknown>> })?.nodes.find(n => n.id === 'ctr-1');
    expect(savedCtr?.command).toEqual(['/bin/sh', '-c', 'apache2-foreground']);
    expect(savedCtr?.entrypoint).toEqual(['/docker-entrypoint.sh']);
  });

  it('saves OpenStack custom-CIDR (10.40.1.0/24) hybrid template cleanly and separates coordinate-less VM and container nodes', async () => {
    writeAdminSession({ token: 'dev-admin-token', profile: editorSessionState.profile });
    setCloudWorkspaceSelection(editorSessionState.profile.id, 'os-space-1');
    workspaceState.value = {
      workspace: {
        id: 'os-space-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'os-ctx-1',
        contexts: [{ id: 'os-ctx-1', regionId: 'RegionOne', provider: 'openstack', status: 'ready' }],
        capabilities: { provisioning: true, containerTopology: true },
      },
    };
    fetchOpenStackFlavorsMock.mockResolvedValue([]);
    fetchOpenStackContainerImagesMock.mockResolvedValue({ registryUrl: 'registry.local', items: [] });
    fetchPlatformImagesMock.mockResolvedValue({
      items: [
        {
          id: 'os-img-1',
          provider: 'openstack',
          regionId: 'RegionOne',
          imageId: '660e8400-e29b-41d4-a716-446655440099',
          displayName: 'Ubuntu 24.04',
          enabled: true,
          visibility: 'platform',
        },
      ],
    });
    const hybridTemplate: RangeTemplate = {
      ...templateFixture({
        id: 'os-hybrid-no-coords',
        name: 'OpenStack 教学混合实操靶场',
        slug: 'os-teach-hybrid',
        revision: 1,
        status: 'private',
        topologySpec: {
          vpcCidr: '10.40.0.0/16',
          networkZones: [{ key: 'zone-1', name: '教学子网', purpose: 'dmz', cidr: '10.40.1.0/24', isPublicEntry: true }],
          hosts: [{ key: 'vm-1', name: '跳板机 VM', zoneKey: 'zone-1', role: 'entry', privateIp: '10.40.1.10', exposePublic: false }],
          publicEntry: { hostKey: 'vm-1', protocols: [{ protocol: 'ssh', port: 22 }] },
        },
        topologyGraph: {
          schemaVersion: '2.0.0',
          nodes: [
            { id: 'router-1', kind: 'router', label: '核心路由器', routeRole: 'vpc', egressType: 'none', bindEip: false },
            { id: 'sw-1', kind: 'switch', label: '教学子网', zoneKey: 'zone-1', cidr: '10.40.1.0/24', purpose: 'dmz' },
            {
              id: 'vm-1',
              kind: 'ecs',
              label: '跳板机 VM',
              zoneKey: 'zone-1',
              role: 'entry',
              privateIp: '10.40.1.10',
              exposePublic: false,
              image: 'Ubuntu 24.04',
              platformImageAssetId: 'os-img-1',
              imageId: '660e8400-e29b-41d4-a716-446655440099',
              imageStrategy: { mode: 'fixed', imageId: '660e8400-e29b-41d4-a716-446655440099' },
              nics: [{ id: 'nic-1', switchId: 'sw-1', zoneKey: 'zone-1', privateIp: '10.40.1.10', secondaryIps: [], securityGroupRules: [] }],
            },
            {
              id: 'ctr-1',
              kind: 'container',
              label: 'Web 实操容器',
              image: 'registry.local/labs/dvwa:2.4',
              zoneKey: 'zone-1',
              switchId: 'sw-1',
              fixedIp: '10.40.1.20',
            },
          ],
          edges: [
            { id: 'e-0', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
            { id: 'e-1', fromNodeId: 'sw-1', toNodeId: 'vm-1', relationType: 'manual' },
            { id: 'e-2', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
          ],
        },
      }),
      cloudProvider: 'openstack',
    };

    render(<TemplateEditorScreen template={hybridTemplate} />);
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));

    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]?.[3];
    expect((payload?.topologySpec as { vpcCidr?: string })?.vpcCidr).toBe('10.40.0.0/16');
    const savedNodes = (payload?.topologyGraph as { nodes: Array<{ id: string; position?: { x: number; y: number } }> })?.nodes ?? [];
    const vmPos = savedNodes.find(n => n.id === 'vm-1')?.position;
    const ctrPos = savedNodes.find(n => n.id === 'ctr-1')?.position;
    expect(vmPos).toBeTruthy();
    expect(ctrPos).toBeTruthy();
    expect(Math.abs((ctrPos?.y ?? 0) - (vmPos?.y ?? 0))).toBeGreaterThanOrEqual(100);
  });

  it('leaves cleanly with no false dirty state on legacy/note/resized regions and clears cache on discard', async () => {
    const templateWithRegions = {
      ...userFlowTemplate('template-clean-regions'),
      topologyGraph: {
        ...userFlowTemplate('template-clean-regions').topologyGraph,
        nodes: userFlowTemplate('template-clean-regions').topologyGraph.nodes.map((node: any) =>
          node.kind === 'ecs' ? { ...node, icon: 'firewall' } : node,
        ),
        regions: [
          { kind: 'manual', id: 'legacy-note', title: '你好', color: '#1f5fbf', borderStyle: 'dashed', fill: 'tint', x: 100, y: 100, width: 320, height: 180 },
          { kind: 'network', id: 'zone/switch-1', title: '10.0.0.0/24', color: '#2765a8', borderStyle: 'solid', fill: 'tint', x: 40, y: 20, width: 700, height: 420 },
        ],
      },
    };
    const { unmount } = render(<TemplateEditorScreen template={templateWithRegions} />);
    expect(screen.queryByText('已更新画布区域。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'flow commit viewport' }));
    fireEvent.click(screen.getByRole('button', { name: '返回编排中心' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    expect(pushMock).toHaveBeenCalledWith('/admin/scenarios');

    // Now make a real change, discard it, and verify reopening has zero dirty state and no stale banner.
    pushMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'flow commit positions' }));
    fireEvent.click(screen.getByRole('button', { name: '返回编排中心' }));
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/scenarios'));
    expect(window.localStorage.getItem(workspaceStorageKey('template-editor:topology-cache:template-clean-regions:1'))).toBeNull();

    unmount();
    pushMock.mockClear();
    render(<TemplateEditorScreen template={templateWithRegions} />);
    expect(screen.queryByText('已更新画布区域。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回编排中心' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    expect(pushMock).toHaveBeenCalledWith('/admin/scenarios');
  });

  it('preserves custom container node icon across reload and save without false dirty state', async () => {
    writeAdminSession({ token: 'dev-admin-token', profile: editorSessionState.profile });
    setCloudWorkspaceSelection(editorSessionState.profile.id, 'os-space-1');
    workspaceState.value = {
      isReady: true,
      workspace: { id: 'os-space-1', displayName: 'OpenStack Lab', provider: 'openstack', isReadOnly: false, capabilities: { provisioning: true } },
      activeContext: { id: 'ctx-os-1', regionId: 'RegionOne', provider: 'openstack' },
    };
    fetchOpenStackFlavorsMock.mockResolvedValue([]);
    fetchOpenStackContainerImagesMock.mockResolvedValue({ registryUrl: 'registry.local', items: [] });
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });
    const containerTemplate: RangeTemplate = {
      ...templateFixture({
        id: 'template-openstack-container-icon',
        name: 'OpenStack 容器图标测试',
        slug: 'os-container-icon-test',
        revision: 1,
        status: 'private',
        topologyGraph: {
          schemaVersion: '2.0.0',
          nodes: [
            { id: 'router-1', kind: 'router', label: '核心路由器', position: { x: 100, y: 180 }, routeRole: 'vpc', egressType: 'none', bindEip: false },
            { id: 'sw-1', kind: 'switch', label: '教学子网', position: { x: 340, y: 180 }, zoneKey: 'zone-1', cidr: '10.40.1.0/24', purpose: 'dmz' },
            {
              id: 'ctr-1',
              kind: 'container',
              label: 'Web Container',
              icon: 'web',
              position: { x: 580, y: 180 },
              image: 'registry.local/lab/web:v1',
              zoneKey: 'zone-1',
              switchId: 'sw-1',
              fixedIp: '10.40.1.20',
              ports: [{ containerPort: 80, protocol: 'tcp' }],
              env: {},
              cpuLimit: 1,
              memoryLimitMb: 512,
              diskQuotaGb: 10,
            },
          ],
          edges: [
            { id: 'e-0', fromNodeId: 'router-1', toNodeId: 'sw-1', relationType: 'manual' },
            { id: 'e-1', fromNodeId: 'sw-1', toNodeId: 'ctr-1', relationType: 'manual' },
          ],
        },
      }),
      cloudProvider: 'openstack',
    };
    validateAndSaveRangeTemplateMock.mockResolvedValue({
      ...containerTemplate,
      revision: 2,
    });

    render(<TemplateEditorScreen template={containerTemplate} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '检测与保存' })).toBeTruthy());

    // Leaving without edits should not trigger unsaved-changes dialog (custom container icon matches saved state).
    fireEvent.click(screen.getByRole('button', { name: '返回编排中心' }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改' })).toBeNull();
    expect(pushMock).toHaveBeenCalledWith('/admin/scenarios');

    // Saving preserves the custom container icon.
    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));
    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]?.[3];
    const savedNodes = (payload?.topologyGraph as { nodes: Array<{ id: string; icon?: string }> })?.nodes ?? [];
    expect(savedNodes.find(n => n.id === 'ctr-1')?.icon).toBe('web');
  });
});
