import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const singleSessionState = vi.hoisted(() => ({ profile: { id: 'fixture-user', username: 'fixture', role: 'user' as 'user' | 'admin' } as import('../../lib/admin-types').AdminProfile }));
const mocks = vi.hoisted(() => ({
  fetchInstances: vi.fn(), fetchJobs: vi.fn(), fetchImages: vi.fn(), fetchAvailability: vi.fn(),
  fetchWorkspaceFlavors: vi.fn(), fetchContainerLeases: vi.fn(), fetchContainerImages: vi.fn(),
  launchContainer: vi.fn(), runContainerAction: vi.fn(), issueProxySession: vi.fn(),
  launchSingle: vi.fn(), destroyBatch: vi.fn(), triggerAction: vi.fn(), replace: vi.fn(),
  searchParams: { value: '' },
}));
const workspaceState = vi.hoisted(() => ({ value: null as any }));

vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => workspaceState.value,
  cloudProviderLabel: (p: string) => (p === 'tencent_cloud' ? '腾讯云' : p === 'openstack' ? 'OpenStack' : '阿里云'),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: mocks.replace }), useSearchParams: () => new URLSearchParams(mocks.searchParams.value) }));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ token: 'dev-admin-token', profile: singleSessionState.profile, isAdmin: singleSessionState.profile.role === 'admin', isReady: true, login: vi.fn(), logout: vi.fn() }),
}));
vi.mock('../../lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api')),
  fetchPackedImageTasks: async () => [],
  fetchSingleInstances: mocks.fetchInstances,
  fetchProvisionJobs: mocks.fetchJobs,
  fetchPlatformImages: mocks.fetchImages,
  fetchInstanceTypeAvailability: mocks.fetchAvailability,
  fetchWorkspaceOpenStackFlavors: mocks.fetchWorkspaceFlavors,
  fetchOpenStackContainerLeases: mocks.fetchContainerLeases,
  fetchOpenStackContainerImages: mocks.fetchContainerImages,
  launchOpenStackSingleContainer: mocks.launchContainer,
  runOpenStackContainerAction: mocks.runContainerAction,
  issueOpenStackContainerProxySession: mocks.issueProxySession,
  launchSingleInstances: mocks.launchSingle,
  destroySingleInstanceBatch: mocks.destroyBatch,
  triggerSingleInstanceAction: mocks.triggerAction,
}));

import { SingleInstancesScreen } from './single-instances-screen';

vi.stubGlobal('ResizeObserver', class { disconnect() {} observe() {} unobserve() {} });

async function openCreateDialog() {
  const button = await waitFor(() => {
    const btn = screen.getByRole('button', { name: '创建实例' });
    expect(btn.hasAttribute('disabled')).toBe(false);
    return btn;
  });
  fireEvent.click(button);
  const dialog = await screen.findByRole('dialog', { name: '创建实例' });
  await waitFor(() => expect(within(dialog).getByRole('combobox', { name: '镜像' })).toHaveProperty('disabled', false));
  return dialog;
}

async function actionItem(name: string) {
  for (const trigger of await screen.findAllByRole('button', { name: '更多操作' })) {
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const item = screen.queryByRole('menuitem', { name });
    if (item) return item;
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  }
  throw new Error('Missing menu action: ' + name);
}

beforeEach(() => {
  vi.clearAllMocks();
  singleSessionState.profile = { id: 'fixture-user', username: 'fixture', role: 'user' };
  workspaceState.value = null;
  mocks.searchParams.value = '';
  mocks.fetchInstances.mockResolvedValue([]);
  mocks.fetchJobs.mockResolvedValue([]);
  mocks.fetchImages.mockResolvedValue({ items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu', enabled: true, sizeGiB: 40 }] });
  mocks.fetchAvailability.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: null, matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
  mocks.fetchWorkspaceFlavors.mockResolvedValue([]);
  mocks.fetchContainerLeases.mockResolvedValue({ items: [] });
  mocks.fetchContainerImages.mockResolvedValue({ registryUrl: 'registry.local', items: [] });
});
afterEach(cleanup);

describe('SingleInstancesScreen core invariants', () => {
  it('reuses identical idempotency key on retry after lost launch response and rotates key when parameters change', async () => {
    mocks.launchSingle.mockRejectedValue(new TypeError('Network lost'));
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'batch-once' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu (m-123)' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    await waitFor(() => expect(mocks.fetchAvailability).toHaveBeenCalled());
    const form = screen.getByRole('button', { name: '确认创建' }).closest('[role=dialog]')!.querySelector('form')!;
    fireEvent.submit(form); fireEvent.submit(form);
    await screen.findByText(/创建结果尚未确认/);
    expect(mocks.launchSingle).toHaveBeenCalledTimes(1);
    const firstCall = mocks.launchSingle.mock.calls[0]!;
    expect(firstCall[3]).toMatch(/^[0-9a-f-]{36}$/);

    fireEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(mocks.launchSingle).toHaveBeenCalledTimes(2));
    expect(mocks.launchSingle.mock.calls[1]).toEqual(firstCall);

    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'different-batch' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(mocks.launchSingle).toHaveBeenCalledTimes(3));
    expect(mocks.launchSingle.mock.calls[2]![3]).not.toBe(firstCall[3]);
  });

  it('blocks undersized system disk and non-saleable CPU/memory combinations before submitting', async () => {
    mocks.fetchImages.mockResolvedValue({ items: [{ id: 'img-big', imageId: 'm-big', displayName: 'BigWin', enabled: true, sizeGiB: 80 }] });
    mocks.fetchAvailability.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: false, regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: '当前规格不可售', matches: [] });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const dialog = await openCreateDialog();
    fireEvent.change(within(dialog).getByLabelText('实例名'), { target: { value: 'blocked-vm' } });
    fireEvent.change(within(dialog).getByLabelText('镜像'), { target: { value: 'BigWin (m-big)' } });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.change(within(dialog).getByLabelText('磁盘大小'), { target: { value: '40' } });
    fireEvent.submit(document.getElementById('single-instance-create-form')!);
    expect(mocks.launchSingle).not.toHaveBeenCalled();
  });

  it('requires explicit confirmation before destroying an active instance', async () => {
    mocks.fetchInstances.mockResolvedValue([{ id: 'single-1', name: 'Web 靶机', instanceMode: 'single', status: 'running', createdAt: '2026-10-01T00:00:00Z', accessEntry: { publicIp: '1.2.3.4' } }]);
    mocks.triggerAction.mockResolvedValue({ jobId: 'destroy-1' });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('Web 靶机');
    fireEvent.click(await actionItem('销毁实例'));
    expect(mocks.triggerAction).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));
    await waitFor(() => expect(mocks.triggerAction).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'single-1', 'destroy', {}));
  });

  it('loads OpenStack flavors for non-admin users without activeCloudAccountContextId and submits selected flavor', async () => {
    singleSessionState.profile = {
      id: 'non-admin', username: 'author', role: 'user', isPlatformManager: false, rbacMode: 'enforce',
      modules: ['range'], cloudWorkspaceId: 'ws-os-1',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'ws-os-1', permissions: ['module.range.access', 'range.instance.read', 'range.instance.create', 'range.image.read'] }],
    };
    workspaceState.value = {
      workspace: {
        id: 'ws-os-1', provider: 'openstack', isReadOnly: false,
        activeCloudAccountContextId: null, contexts: [],
        capabilities: { provisioning: true, containerSingle: true },
      },
    };
    mocks.fetchImages.mockResolvedValue({ items: [{ id: 'os-img-1', provider: 'openstack', regionId: 'RegionOne', imageId: '660e8400-e29b-41d4-a716-446655440030', displayName: 'Ubuntu 24.04 OS', enabled: true }] });
    mocks.fetchWorkspaceFlavors.mockResolvedValue([
      { id: 'flv-4c8g', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 },
      { id: 'flv-2c2g', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20 },
    ]);
    mocks.launchSingle.mockResolvedValue({ batch: { id: 'b-os-1' }, instances: [] });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const dialog = await openCreateDialog();
    await waitFor(() => expect(mocks.fetchWorkspaceFlavors).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', undefined, 'ws-os-1'));
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: 'OpenStack 规格' })).toBeTruthy());

    fireEvent.click(within(dialog).getByRole('combobox', { name: 'OpenStack 规格' }));
    expect(screen.getAllByRole('option').map(el => el.textContent?.trim())).toEqual([
      'cr.2c2g · 2 vCPU / 2 GiB',
      'cr.4c8g · 4 vCPU / 8 GiB',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'cr.2c2g · 2 vCPU / 2 GiB' }));
    fireEvent.change(within(dialog).getByLabelText('磁盘大小'), { target: { value: '25' } });
    fireEvent.change(within(dialog).getByLabelText('实例名'), { target: { value: 'os-vm-exact' } });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));

    await waitFor(() =>
      expect(mocks.launchSingle).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        expect.objectContaining({ name: 'os-vm-exact', flavorName: 'cr.2c2g', cpu: 2, memory: 2, systemDiskSize: 25 }),
        expect.any(String),
      ),
    );
  });
});
