// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeAdminSession } from '../../../lib/admin-auth-storage';
import { setCloudWorkspaceSelection } from '../../../lib/cloud-workspace-selection';
import type { AdminProfile, RangeTemplate } from '../../../lib/admin-types';
import type { TopologyFlowCanvas } from './topology-flow-canvas';

const editorQueryState = vi.hoisted(() => ({ value: '' }));
const workspaceState = vi.hoisted(() => ({ value: null as any }));
const editorSessionState = vi.hoisted(() => ({ profile: { id: 'template-author-fixture', username: 'author', role: 'admin' } as AdminProfile }));
vi.mock('../cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState.value }));

function TopologyFlowCanvasMock({ mode, nodes, onAddNode, onNodeActivate, onSelectionChange, onViewportCommit }: React.ComponentProps<typeof TopologyFlowCanvas>) {
  return (
    <section data-testid="topology-flow-canvas" data-mode={mode}>
      <button onClick={() => onAddNode('ecs')} type="button">虚拟主机 virtual client</button>
      <button onClick={() => onViewportCommit({ x: -80, y: 40, zoom: 1.2 })} type="button">flow commit viewport</button>
      {nodes.map(node => (
        <button
          key={node.id}
          type="button"
          onClick={() => {
            onSelectionChange({ nodeIds: [node.id], edgeIds: [] });
            onNodeActivate(node.id);
          }}
        >
          {node.label}
        </button>
      ))}
    </section>
  );
}

const {
  fetchRangeTemplateByIdMock, createRangeTemplateMock, validateAndSaveRangeTemplateMock,
  shareRangeTemplateMock, fetchPlatformImagesMock, fetchInstanceTypeAvailabilityMock,
  fetchWorkspaceOpenStackFlavorsMock, fetchOpenStackContainerImagesMock, replaceMock, pushMock,
} = vi.hoisted(() => ({
  fetchRangeTemplateByIdMock: vi.fn(), createRangeTemplateMock: vi.fn(), validateAndSaveRangeTemplateMock: vi.fn(),
  shareRangeTemplateMock: vi.fn(), fetchPlatformImagesMock: vi.fn(), fetchInstanceTypeAvailabilityMock: vi.fn(),
  fetchWorkspaceOpenStackFlavorsMock: vi.fn(), fetchOpenStackContainerImagesMock: vi.fn(),
  replaceMock: vi.fn(), pushMock: vi.fn(),
}));

vi.mock('../../../lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('../../../lib/admin-api')>('../../../lib/admin-api')),
  fetchRangeTemplateById: fetchRangeTemplateByIdMock,
  createRangeTemplate: createRangeTemplateMock,
  validateAndSaveRangeTemplate: validateAndSaveRangeTemplateMock,
  shareRangeTemplate: shareRangeTemplateMock,
  fetchPlatformImages: fetchPlatformImagesMock,
  fetchInstanceTypeAvailability: fetchInstanceTypeAvailabilityMock,
  fetchWorkspaceOpenStackFlavors: fetchWorkspaceOpenStackFlavorsMock,
  fetchOpenStackContainerImages: fetchOpenStackContainerImagesMock,
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(editorQueryState.value), useRouter: () => ({ replace: replaceMock, push: pushMock }) }));
vi.mock('./topology-flow-canvas', () => ({ TopologyFlowCanvas: TopologyFlowCanvasMock }));
vi.mock('../use-admin-session', () => ({
  useAdminSession: () => ({ isReady: true, token: 'dev-admin-token', profile: editorSessionState.profile, logout: () => undefined }),
}));

import { TemplateEditorScreen } from './template-editor-screen';

function templateFixture(overrides: Partial<RangeTemplate> = {}): RangeTemplate {
  return {
    id: 'template-1', name: '企业攻防靶场', slug: 'enterprise-range', status: 'private',
    revision: 1, canManage: true, topologyGraph: { schemaVersion: '2.0.0', nodes: [], edges: [] }, ...overrides,
  };
}

function selectAdminOption(controlName: string, optionName: string) {
  fireEvent.click(screen.getByRole('combobox', { name: controlName }));
  fireEvent.click(screen.getByRole('option', { name: optionName }));
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear(); window.sessionStorage.clear();
  editorQueryState.value = '';
  workspaceState.value = null;
  editorSessionState.profile = { id: 'template-author-fixture', username: 'author', role: 'admin' };
  fetchPlatformImagesMock.mockResolvedValue({
    items: [{ id: 'platform-image-1', displayName: 'Ubuntu 24.04 LTS', imageId: 'ubuntu_24_04_x64_20G_alibase', provider: 'alibaba_cloud', accountUid: null, accountScopeKey: 'public:cn-hangzhou', regionId: 'cn-hangzhou', sourceScope: 'public', enabled: true, tags: [] }],
  });
  fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: null, matches: [{ instanceTypeId: 'ecs.e-c1m1.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
  fetchWorkspaceOpenStackFlavorsMock.mockResolvedValue([]);
  fetchOpenStackContainerImagesMock.mockResolvedValue({ registryUrl: 'registry.local', items: [] });
  validateAndSaveRangeTemplateMock.mockImplementation(async (_url, _token, _id, payload) => templateFixture({ revision: 2, ...payload }));
});
afterEach(cleanup);

describe('TemplateEditorScreen core invariants', () => {
  it('enforces read-only when canManage is false and immediately drops edit mode on scoped write revocation', async () => {
    render(<TemplateEditorScreen template={templateFixture({ canManage: false })} />);
    expect((await screen.findByTestId('topology-flow-canvas')).getAttribute('data-mode')).toBe('readonly');
    fireEvent.click(screen.getByRole('button', { name: '虚拟主机 virtual client' }));
    expect(screen.queryByRole('button', { name: 'ECS 1' })).toBeNull();
    cleanup();

    workspaceState.value = { workspace: { id: 'ws-a', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true } } };
    editorSessionState.profile = {
      id: 'author', username: 'author', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'ws-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'ws-a', permissions: ['module.range.access', 'range.template.read', 'range.template.write', 'range.image.read'] }],
    };
    const view = render(<TemplateEditorScreen template={templateFixture({ ownerUserId: 'author', canManage: true })} />);
    expect((await screen.findByTestId('topology-flow-canvas')).getAttribute('data-mode')).toBe('edit');
    editorSessionState.profile = { ...editorSessionState.profile, permissionGrants: [{ scopeType: 'workspace', scopeId: 'ws-a', permissions: ['module.range.access', 'range.template.read'] }] };
    view.rerender(<TemplateEditorScreen template={templateFixture({ ownerUserId: 'author', canManage: true })} />);
    expect(screen.getByTestId('topology-flow-canvas').getAttribute('data-mode')).toBe('readonly');
  });

  it('guards unsaved topology edits before leaving while allowing direct return on viewport-only changes', async () => {
    editorQueryState.value = 'returnTo=%2Fadmin%2Fworkbench';
    render(<TemplateEditorScreen template={templateFixture()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'flow commit viewport' }));
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(pushMock).toHaveBeenCalledWith('/admin/workbench');
    cleanup();

    pushMock.mockReset();
    render(<TemplateEditorScreen template={templateFixture()} />);
    fireEvent.click(await screen.findByRole('button', { name: '虚拟主机 virtual client' }));
    fireEvent.click(screen.getByRole('button', { name: '返回工作台' }));
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/admin/workbench'));
  });

  it('loads OpenStack flavors for non-admin users without activeCloudAccountContextId and saves selected flavor', async () => {
    editorSessionState.profile = {
      id: 'non-admin-author', username: 'author', role: 'user', isPlatformManager: false, rbacMode: 'enforce',
      modules: ['range'], cloudWorkspaceId: 'os-space-1',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'os-space-1', permissions: ['module.range.access', 'range.template.read', 'range.template.write', 'range.image.read'] }],
    };
    writeAdminSession({ token: 'dev-admin-token', profile: editorSessionState.profile });
    setCloudWorkspaceSelection(editorSessionState.profile.id, 'os-space-1');
    // Non-admin workspace response has activeCloudAccountContextId stripped to null & empty contexts
    workspaceState.value = {
      workspace: {
        id: 'os-space-1', provider: 'openstack', isReadOnly: false,
        activeCloudAccountContextId: null, contexts: [],
        capabilities: { provisioning: true, containerTopology: true },
      },
    };
    fetchWorkspaceOpenStackFlavorsMock.mockResolvedValue([
      { id: 'flv-1', name: 'm1.small', vcpus: 2, ram: 2048, disk: 40 },
      { id: 'flv-2', name: 'm1.large', vcpus: 8, ram: 16384, disk: 100 },
    ]);

    const osTemplate: RangeTemplate = {
      ...templateFixture({
        id: 'os-tpl-flv', ownerUserId: 'non-admin-author', revision: 1, status: 'private',
        topologyGraph: {
          schemaVersion: '2.0.0',
          nodes: [
            { id: 'router-1', kind: 'router', label: '核心路由器', routeRole: 'root', egressType: 'internet', bindEip: true, position: { x: 40, y: 100 } },
            { id: 'sw-1', kind: 'switch', label: '业务子网', zoneKey: 'zone-1', cidr: '10.0.1.0/24', purpose: 'business-zone', position: { x: 180, y: 100 } },
            {
              id: 'ecs-1', kind: 'ecs', label: '靶机 1', zoneKey: 'zone-1', role: 'host', privateIp: '10.0.1.10',
              exposePublic: false, image: 'Ubuntu 24.04 LTS', imageId: 'ubuntu_24_04_x64_20G_alibase',
              platformImageAssetId: 'platform-image-1', cpu: 2, memory: 2, dnatMappings: [],
              networkInterfaces: [{ zoneKey: 'zone-1', privateIp: '10.0.1.10' }], portGroups: [],
              nics: [{ id: 'nic-1', switchId: 'sw-1', privateIp: '10.0.1.10', secondaryIps: [], securityGroupRules: [] }],
              initScript: '', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_24_04_x64_20G_alibase' },
              instanceTypeStrategy: { mode: 'auto', preferredInstanceTypes: [] }, position: { x: 320, y: 100 },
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
    await waitFor(() => expect(fetchWorkspaceOpenStackFlavorsMock).toHaveBeenCalledWith(expect.any(String), 'dev-admin-token', undefined, 'os-space-1'));

    fireEvent.click(screen.getByRole('button', { name: '靶机 1' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'OpenStack 规格' })).toBeTruthy());
    selectAdminOption('OpenStack 规格', 'm1.large · 8 vCPU / 16 GiB');

    fireEvent.click(screen.getByRole('button', { name: '检测与保存' }));
    await waitFor(() => expect(validateAndSaveRangeTemplateMock).toHaveBeenCalledTimes(1));
    const payload = validateAndSaveRangeTemplateMock.mock.calls[0]?.[3];
    expect(payload?.expectedRevision).toBe(1);
    const savedHost = (payload?.topologyGraph as { nodes: Array<Record<string, unknown>> })?.nodes.find(n => n.id === 'ecs-1');
    expect(savedHost?.instanceType).toBe('m1.large');
    expect(JSON.stringify(payload)).not.toContain('ecs.');
  });
});
