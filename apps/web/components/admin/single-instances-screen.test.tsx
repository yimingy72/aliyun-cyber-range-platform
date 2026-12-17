import React from 'react';

async function actionItem(name: string, batch = false) {
  const existing = screen.queryByRole('menuitem', { name });
  if (existing) return existing;
  for (const trigger of await screen.findAllByRole('button', { name: batch ? '更多批次操作' : '更多操作' })) {
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const item = screen.queryByRole('menuitem', { name });
    if (item) return item;
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  }
  throw new Error('Missing menu action: ' + name);
}

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminScreenCacheProvider, useAdminScreenCache } from '../../lib/admin-screen-cache';

const singleSessionState = vi.hoisted(() => ({ profile: { id: 'fixture-user', username: 'fixture', role: 'user' as 'user' | 'admin' } }));

const {
  fetchSingleInstancesMock,
  fetchProvisionJobsMock,
  fetchPlatformImagesMock,
  fetchInstanceTypeAvailabilityMock,
  fetchOpenStackFlavorsMock,
  fetchOpenStackContainerLeasesMock,
  fetchOpenStackContainerImagesMock,
  launchOpenStackSingleContainerMock,
  runOpenStackContainerActionMock,
  issueOpenStackContainerProxySessionMock,
  launchSingleInstancesMock,
  destroySingleInstanceBatchMock,
  triggerSingleInstanceActionMock,
} = vi.hoisted(() => ({
  fetchSingleInstancesMock: vi.fn(),
  fetchProvisionJobsMock: vi.fn(),
  fetchPlatformImagesMock: vi.fn(),
  fetchInstanceTypeAvailabilityMock: vi.fn(),
  fetchOpenStackFlavorsMock: vi.fn(),
  fetchOpenStackContainerLeasesMock: vi.fn(),
  fetchOpenStackContainerImagesMock: vi.fn(),
  launchOpenStackSingleContainerMock: vi.fn(),
  runOpenStackContainerActionMock: vi.fn(),
  issueOpenStackContainerProxySessionMock: vi.fn(),
  launchSingleInstancesMock: vi.fn(),
  destroySingleInstanceBatchMock: vi.fn(),
  triggerSingleInstanceActionMock: vi.fn(),
}));

const { replaceMock, routerMock, searchParamsState } = vi.hoisted(() => {
  const replaceMock = vi.fn();

  return {
    replaceMock,
    routerMock: { replace: replaceMock },
    searchParamsState: { value: '' },
  };
});

const { openWindowMock } = vi.hoisted(() => ({
  openWindowMock: vi.fn(),
}));

const { writeTextMock } = vi.hoisted(() => ({
  writeTextMock: vi.fn(),
}));

const workspaceState = vi.hoisted(() => ({
  value: null as null | {
    workspace: {
      id?: string;
      provider: string;
      isReadOnly: boolean;
      activeCloudAccountContextId?: string;
      contexts?: Array<{ id: string; regionId?: string }>;
      capabilities: { provisioning: boolean; containerSingle?: boolean; powerControl?: boolean; expiryUpdate?: boolean };
    };
  },
}));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState.value, cloudProviderLabel: (provider: string) => provider === 'tencent_cloud' ? '腾讯云' : provider === 'openstack' ? 'OpenStack' : '阿里云' }));

const { createObjectUrlMock, revokeObjectUrlMock } = vi.hoisted(() => ({
  createObjectUrlMock: vi.fn(),
  revokeObjectUrlMock: vi.fn(),
}));

const { openedWindowState } = vi.hoisted(() => ({
  openedWindowState: {
    location: { href: '' },
    opener: 'not-null' as unknown,
    close: vi.fn(),
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  useSearchParams: () => new URLSearchParams(searchParamsState.value),
}));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    token: 'dev-admin-token',
    profile: singleSessionState.profile,
    isAdmin: singleSessionState.profile.role === 'admin',
    isReady: true,
    login: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock('../../lib/admin-api', async () => ({
  ...await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api'),
  fetchPackedImageTasks: async () => [],
  fetchSingleInstances: fetchSingleInstancesMock,
  fetchProvisionJobs: fetchProvisionJobsMock,
  fetchPlatformImages: fetchPlatformImagesMock,
  fetchInstanceTypeAvailability: fetchInstanceTypeAvailabilityMock,
  fetchOpenStackFlavors: fetchOpenStackFlavorsMock,
  fetchOpenStackContainerLeases: fetchOpenStackContainerLeasesMock,
  fetchOpenStackContainerImages: fetchOpenStackContainerImagesMock,
  launchOpenStackSingleContainer: launchOpenStackSingleContainerMock,
  runOpenStackContainerAction: runOpenStackContainerActionMock,
  issueOpenStackContainerProxySession: issueOpenStackContainerProxySessionMock,
  launchSingleInstances: launchSingleInstancesMock,
  destroySingleInstanceBatch: destroySingleInstanceBatchMock,
  triggerSingleInstanceAction: triggerSingleInstanceActionMock,
}));

import { AdminApiError } from '../../lib/admin-api';
import { formatCompactTimeRange } from '@/lib/range-instance-batches';
import { SingleInstancesScreen } from './single-instances-screen';

class ResizeObserverMock {
  disconnect() {}

  observe() {}

  unobserve() {}
}

vi.stubGlobal('ResizeObserver', ResizeObserverMock);

function formatExpectedDateTime(value: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(new Date(value))
    .replace(/\//g, '-');
}

function readBlobAsBytes(blob: Blob) {
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();

    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(blob);
  });
}

async function openCreateDialog({ waitForImages = true } = {}) {
  const button = await waitFor(() => {
    const button = screen.getByRole('button', { name: '创建实例' });
    expect(button.hasAttribute('disabled')).toBe(false);
    return button;
  });
  fireEvent.click(button);
  const dialog = await screen.findByRole('dialog', { name: '创建实例' });
  if (waitForImages) await waitFor(() => expect(within(dialog).getByRole('combobox', { name: '镜像' })).toHaveProperty('disabled', false));
  return dialog;
}

describe('SingleInstancesScreen', () => {
  it('replaces an earlier owner selection when returning through an explicit homepage exception link', async () => {
    singleSessionState.profile.role = 'admin';
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    const view = render(<SingleInstancesScreen />);
    await waitFor(() => expect(fetchSingleInstancesMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('combobox', { name: '实例归属' }));
    fireEvent.click(screen.getByRole('option', { name: '全部用户' }));
    await waitFor(() => expect(fetchSingleInstancesMock.mock.calls.at(-1)?.[2]).toEqual({ view: 'active', owner: 'all' }));
    fireEvent.click(screen.getByRole('combobox', { name: '实例归属' }));
    fireEvent.click(screen.getByRole('option', { name: '仅本人' }));
    await waitFor(() => expect(fetchSingleInstancesMock.mock.calls.at(-1)?.[2]).toEqual({ view: 'active' }));
    searchParamsState.value = 'owner=all&instanceId=home-exception&returnTo=%2Fadmin%2Fworkbench';
    view.rerender(<SingleInstancesScreen />);
    await waitFor(() => expect(fetchSingleInstancesMock.mock.calls.at(-1)?.[2]).toEqual({ view: 'active', owner: 'all', instanceId: 'home-exception' }));
    expect(screen.getByRole('combobox', { name: '实例归属' }).textContent).toContain('全部用户');
  });

  it.each(['admin', 'user'] as const)('honors an all-owner homepage link only for the effective %s session', async role => {
    singleSessionState.profile.role = role;
    searchParamsState.value = 'owner=all&instanceId=home-exception&view=history&returnTo=%2Fadmin%2Fworkbench';
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    render(<SingleInstancesScreen />);
    await waitFor(() => expect(fetchSingleInstancesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      view: 'history', historyJobs: true, instanceId: 'home-exception', ...(role === 'admin' ? { owner: 'all' } : {}),
    }));
    if (role === 'user') expect(screen.queryByRole('combobox', { name: '实例归属' })).toBeNull();
  });

  it('loads an exact creator-filtered homepage instance and retains its original operations', async () => {
    searchParamsState.value = 'creator=me&instanceId=homepage-single&returnTo=%2Fadmin%2Fworkbench';
    fetchSingleInstancesMock.mockResolvedValue([{ id: 'homepage-single', name: '首页单实例', instanceMode: 'single', status: 'running', createdBy: 'fixture',
      createdAt: '2026-11-15T01:00:00Z', expiresAt: '2100-01-01T00:00:00Z', runtimeOutputs: {}, runtimeCredentials: {}, singleInstanceConfig: { hostKey: 'host', imageDisplayName: 'Ubuntu', cpu: 2, memory: 2 } }]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    render(<SingleInstancesScreen />);
    const name = await screen.findByText('首页单实例');
    await waitFor(() => expect(fetchSingleInstancesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), { view: 'active', creator: 'me', instanceId: 'homepage-single' }));
    expect(name.closest('tr')?.getAttribute('data-state')).toBe('selected');
    expect(screen.getByRole('link', { name: '返回工作台' }).getAttribute('href')).toBe('/admin/workbench');
    expect(within(name.closest('tr')!).getByRole('button', { name: '打开 VNC' })).toBeTruthy();
  });

  it('loads images only when opening the dialog and preserves fields entered while waiting', async () => {
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
    let resolveImages!: (value: unknown) => void;
    fetchPlatformImagesMock.mockReturnValue(new Promise(resolve => { resolveImages = resolve; }));
    render(<SingleInstancesScreen />);

    await screen.findByRole('heading', { name: '实例管理' });
    expect(fetchPlatformImagesMock).not.toHaveBeenCalled();
    await openCreateDialog({ waitForImages: false });
    expect(screen.getByRole('status', { name: '正在加载可用镜像' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '确认创建' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: '训练环境' } });

    await act(async () => {
      resolveImages({ items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu', enabled: true }] });
    });
    expect(screen.getByLabelText('实例名')).toHaveProperty('value', '训练环境');
    expect(screen.getByLabelText('镜像')).toHaveProperty('value', 'Ubuntu (m-123)');
    expect(screen.getByRole('button', { name: '确认创建' })).toHaveProperty('disabled', false);
    expect(launchSingleInstancesMock).not.toHaveBeenCalled();
  });

  it('keeps a successful launch accepted when the following list refresh fails', async () => {
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu', enabled: true }] });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true,
      regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: null,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
    launchSingleInstancesMock.mockImplementation(async () => {
      fetchSingleInstancesMock.mockRejectedValue(new Error('503 read failure'));
      return { batch: { id: 'accepted-batch' }, instances: [] };
    });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'accepted-once' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu (m-123)' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    expect(await screen.findByText('创建任务已受理，实例列表刷新失败。请刷新列表，不要重复创建。')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '创建实例' })).toBeNull();
    expect(screen.queryByText('创建实例失败，请稍后重试。')).toBeNull();
    expect(launchSingleInstancesMock).toHaveBeenCalledTimes(1);
  });

  it('keeps batch parameters and the idempotency key when retrying a lost launch response', async () => {
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu', enabled: true }] });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true,
      regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: null,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
    launchSingleInstancesMock.mockRejectedValue(new TypeError('Network connection lost'));
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'batch-once' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu (m-123)' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
    const form = screen.getByRole('button', { name: '确认创建' }).closest('[role=dialog]')!.querySelector('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await screen.findByText(/创建结果尚未确认/);
    expect(launchSingleInstancesMock).toHaveBeenCalledTimes(1);
    const firstRequest = launchSingleInstancesMock.mock.calls[0];
    expect(firstRequest[3]).toMatch(/^[0-9a-f-]{36}$/);
    fireEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(launchSingleInstancesMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: '查询原请求' }).hasAttribute('disabled')).toBe(false));
    expect(launchSingleInstancesMock.mock.calls[1]).toEqual(firstRequest);
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'another-intended-batch' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(launchSingleInstancesMock).toHaveBeenCalledTimes(3));
    expect(launchSingleInstancesMock.mock.calls[2][3]).not.toEqual(firstRequest[3]);
  });

  beforeEach(() => {
    singleSessionState.profile = { id: 'fixture-user', username: 'fixture', role: 'user' };
    workspaceState.value = null;
    fetchSingleInstancesMock.mockReset();
    fetchProvisionJobsMock.mockReset();
    fetchPlatformImagesMock.mockReset();
    fetchInstanceTypeAvailabilityMock.mockReset();
    fetchOpenStackFlavorsMock.mockReset().mockResolvedValue([]);
    fetchOpenStackContainerLeasesMock.mockReset().mockResolvedValue({ items: [] });
    fetchOpenStackContainerImagesMock.mockReset().mockResolvedValue({ registryUrl: 'registry.local', items: [] });
    launchOpenStackSingleContainerMock.mockReset();
    runOpenStackContainerActionMock.mockReset();
    issueOpenStackContainerProxySessionMock.mockReset();
    launchSingleInstancesMock.mockReset();
    destroySingleInstanceBatchMock.mockReset();
    triggerSingleInstanceActionMock.mockReset();
    replaceMock.mockReset();
    searchParamsState.value = '';
    openWindowMock.mockReset();
    writeTextMock.mockReset();
    createObjectUrlMock.mockReset();
    revokeObjectUrlMock.mockReset();
    openedWindowState.location.href = '';
    openedWindowState.opener = 'not-null' as unknown;
    openedWindowState.close.mockReset();
    vi.stubGlobal('open', openWindowMock);
    Object.defineProperty(URL, 'createObjectURL', {
      writable: true,
      value: createObjectUrlMock.mockReturnValue('blob:batch-export'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      writable: true,
      value: revokeObjectUrlMock,
    });
    Object.assign(navigator, {
      clipboard: {
        writeText: writeTextMock,
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps undeveloped provider launches disabled even when that workspace has a usable image', async () => {
    workspaceState.value = { workspace: { provider: 'tencent_cloud', isReadOnly: false, capabilities: { provisioning: false } } };
    fetchSingleInstancesMock.mockResolvedValue([]); fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'workspace-image', imageId: 'img-fixture', displayName: '可用腾讯镜像', enabled: true, sourceSnapshotAvailable: true }] });
    render(<SingleInstancesScreen />);
    await screen.findByRole('heading', { name: '实例管理' });
    expect(screen.getByRole('button', { name: '创建实例' }).getAttribute('aria-description')).toBe('当前未启用单机实例创建。');
    expect((screen.getByRole('button', { name: '创建实例' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '创建实例' }));
    expect(fetchPlatformImagesMock).not.toHaveBeenCalled();
    expect(launchSingleInstancesMock).not.toHaveBeenCalled();
  });

  it('uses Tencent image minimum disk and ten-minute expiry while retaining the existing launch flow', async () => {
    workspaceState.value = { workspace: { provider: 'tencent_cloud', isReadOnly: false, capabilities: { provisioning: true } } };
    fetchSingleInstancesMock.mockResolvedValue({ batches: [], standaloneInstances: [] });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'tencent-image', provider: 'tencent_cloud', accountScopeKey: '100001', regionId: 'ap-shanghai', sourceScope: 'public',
      imageId: 'img-tencent', displayName: 'Tencent Linux', enabled: true, tags: [], architecture: 'x86_64', minimumSystemDiskSize: 80 }] });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, regionId: 'ap-shanghai', zoneId: 'ap-shanghai-1', exactAvailable: true, matches: [{ instanceTypeId: 'S5.MEDIUM2', cpu: 2, memoryGiB: 2, family: 'S5', generation: 'S5', architecture: 'x86_64' }], warning: null });
    launchSingleInstancesMock.mockResolvedValue({ batch: { id: 'new-batch' }, instances: [] });
    render(<SingleInstancesScreen />);
    await openCreateDialog();
    expect((await screen.findByLabelText('磁盘大小') as HTMLInputElement).value).toBe('80');
    expect((screen.getByLabelText('磁盘大小') as HTMLInputElement).min).toBe('80');
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'Tencent instance' } });
    const soon = new Date(Date.now() + 5 * 60_000);
    const localText = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: localText(soon) } });
    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
    fireEvent.submit(document.getElementById('single-instance-create-form')!);
    expect(await screen.findByText('腾讯云实例到期时间至少需要在 10 分钟后。')).toBeTruthy();
    expect(launchSingleInstancesMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: localText(new Date(Date.now() + 60 * 60_000)) } });
    fireEvent.submit(document.getElementById('single-instance-create-form')!);
    await waitFor(() => expect(launchSingleInstancesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ platformImageAssetId: 'tencent-image', systemDiskSize: 80 }), expect.any(String)));
  });

  it('uses the Alibaba image minimum disk and prevents submitting an undersized disk', async () => {
    workspaceState.value = { workspace: { provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true } } };
    fetchSingleInstancesMock.mockResolvedValue({ batches: [], standaloneInstances: [] });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'alibaba-image', provider: 'alibaba_cloud', imageId: 'm-dc01', displayName: 'GOAD-DC01', enabled: true, minimumSystemDiskSize: 64 }] });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, matches: [{ instanceTypeId: 'ecs.fixture', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
    launchSingleInstancesMock.mockResolvedValue({ batch: { id: 'new-batch' }, instances: [] });
    render(<SingleInstancesScreen />);
    await openCreateDialog();
    expect((await screen.findByLabelText('磁盘大小') as HTMLInputElement).value).toBe('64');
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'Alibaba capacity test' } });
    const expiry = new Date(Date.now() + 60 * 60_000);
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) } });
    fireEvent.change(screen.getByLabelText('磁盘大小'), { target: { value: '40' } });
    fireEvent.submit(document.getElementById('single-instance-create-form')!);
    expect(await screen.findByText('系统盘至少需要 64 G。')).toBeTruthy();
    expect(launchSingleInstancesMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('磁盘大小'), { target: { value: '64' } });
    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
    fireEvent.submit(document.getElementById('single-instance-create-form')!);
    await waitFor(() => expect(launchSingleInstancesMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ platformImageAssetId: 'alibaba-image', systemDiskSize: 64 }), expect.any(String)));
  });

  it('queries the original Tencent batch after two minutes without renewing its expiration or key', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-10-11T08:00:00Z').getTime());
    try {
      workspaceState.value = { workspace: { provider: 'tencent_cloud', isReadOnly: false, capabilities: { provisioning: true } } };
      fetchSingleInstancesMock.mockResolvedValue([]); fetchProvisionJobsMock.mockResolvedValue([]);
      fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'tencent-image', provider: 'tencent_cloud', imageId: 'img-tencent', displayName: 'Tencent Linux', enabled: true, tags: [], architecture: 'x86_64', minimumSystemDiskSize: 80 }] });
      fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, matches: [{ instanceTypeId: 'S5.MEDIUM2', cpu: 2, memoryGiB: 2, architecture: 'x86_64' }] });
      launchSingleInstancesMock.mockRejectedValueOnce(new TypeError('Response lost')).mockResolvedValue({ batch: { id: 'original-batch' }, instances: [] });
      render(<SingleInstancesScreen />);
      await openCreateDialog();
      fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'original-intent' } });
      fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2026-10-11T08:11' } });
      await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
      expect((screen.getByRole('button', { name: '确认创建' }) as HTMLButtonElement).formNoValidate).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
      await screen.findByText(/创建结果尚未确认/);
      const original = launchSingleInstancesMock.mock.calls[0];
      now.mockReturnValue(new Date('2026-10-11T08:02:00Z').getTime());
      fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'different-intent' } });
      fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
      await screen.findByText('腾讯云实例到期时间至少需要在 10 分钟后。');
      expect(launchSingleInstancesMock).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'original-intent' } });
      const retry = screen.getByRole('button', { name: '查询原请求' }) as HTMLButtonElement;
      expect(retry.formNoValidate).toBe(true);
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '创建实例' })).toBeNull());
      expect(launchSingleInstancesMock.mock.calls[1]).toEqual(original);
    } finally { now.mockRestore(); }
  });

  it.each(['success', 'unauthorized'])('ignores a late batch launch %s after the workspace page unmounts', async outcome => {
    fetchSingleInstancesMock.mockResolvedValue([]); fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu', enabled: true }] });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });
    let resolve!: (value: unknown) => void; let reject!: (error: unknown) => void;
    launchSingleInstancesMock.mockReturnValue(new Promise((done, fail) => { resolve = done; reject = fail; }));
    const mounted = render(<SingleInstancesScreen />);
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'original-intent' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));
    await waitFor(() => expect(launchSingleInstancesMock).toHaveBeenCalledTimes(1));
    const reads = fetchSingleInstancesMock.mock.calls.length;
    mounted.unmount();
    await act(async () => { if (outcome === 'success') resolve({ batch: { id: 'old-batch' }, instances: [] }); else reject(new AdminApiError(401)); });
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(reads);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('renders list/history, opens create dialog, and submits the launch payload without triggeredBy', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-1',
        name: 'web-lab-01',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        expiresAt: '2026-07-10T12:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        runtimeCredentials: {
          'single-ecs-1': {
            username: 'root',
            password: 'super-secret-password',
          },
        },
        singleInstanceConfig: {
          hostKey: 'single-ecs-1',
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
    ]);

    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: true,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, family: 'c6', generation: '6', architecture: 'x86' }],
      warning: null,
    });
    launchSingleInstancesMock.mockResolvedValue({
      instances: [{ id: 'single-1', name: 'web-lab-01', createdBy: 'admin', instanceMode: 'single', status: 'pending_create' }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('heading', { name: '实例管理' })).toBeTruthy();
    const table = screen.getByRole('table', { name: '实例列表' });
    expect(within(table).getByRole('columnheader', { name: '公网 IP' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: '账号 / 密码' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建实例' })).toBeTruthy();
    expect(await screen.findByText('root / ******')).toBeTruthy();

    await openCreateDialog();
    expect((screen.getByLabelText('密码') as HTMLInputElement).type).toBe('password');
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'web-lab' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu 24.04 LTS (m-123)' } });
    fireEvent.change(screen.getByLabelText('CPU'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('内存'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('磁盘大小'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('启动实例数量'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2026-07-10T12:00' } });
    await waitFor(() =>
      expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        2,
        2,
        'platform-image-1',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));

    await waitFor(() =>
      expect(launchSingleInstancesMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        expect.objectContaining({
          name: 'web-lab',
          platformImageAssetId: 'platform-image-1',
          cpu: 2,
          memory: 2,
          quantity: 2,
        }),
        expect.any(String),
      ),
    );
    expect(launchSingleInstancesMock.mock.calls[0]?.[2]).not.toHaveProperty('systemDiskSize', 0);
    expect(launchSingleInstancesMock.mock.calls[0]?.[2]).not.toHaveProperty('systemDiskSize');
  });

  it('renders batch rows and expands child instances', async () => {
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: 'web-lab-batch',
            imageDisplayName: 'Ubuntu 24.04 LTS',
            imageId: 'm-123',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            quantity: 5,
            createdBy: 'admin',
            createdAt: '2026-07-08T09:00:00.000Z',
            expiresAt: '2026-07-10T12:00:00.000Z',
          },
          instances: [
            {
              id: 'single-1',
              name: 'web-lab-01',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              accessEntry: { publicIp: '47.1.2.3' },
              runtimeCredentials: {
                'single-ecs-1': {
                  username: 'root',
                  password: 'super-secret-password',
                },
              },
              singleInstanceConfig: {
                hostKey: 'single-ecs-1',
                imageDisplayName: 'Ubuntu 24.04 LTS',
                cpu: 2,
                memory: 2,
              },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('web-lab-batch')).toBeTruthy();
    const table = screen.getByRole('table', { name: '实例列表' });
    expect(within(table).getByRole('columnheader', { name: '实例 / 批次' })).toBeTruthy();
    expect(within(table).queryByText('批次', { selector: 'span' })).toBeNull();
    expect(within(table).queryByText('web-lab-01')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开批次 web-lab-batch' }));
    expect(await screen.findByText('web-lab-01')).toBeTruthy();
    expect(screen.getByRole('button', { name: '更多批次操作' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '销毁实例' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开 VNC' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: '重启实例' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '打包为镜像' })).toBeTruthy();
  });

  it('keeps pack image available for a quantity-1 batch child row', async () => {
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: 'single-child-batch',
            imageDisplayName: 'Ubuntu 24.04 LTS',
            imageId: 'm-123',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            quantity: 1,
            createdBy: 'admin',
            createdAt: '2026-07-08T09:00:00.000Z',
            expiresAt: '2026-07-10T12:00:00.000Z',
          },
          instances: [
            {
              id: 'single-1',
              name: 'single-child-01',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              accessEntry: { publicIp: '47.1.2.3' },
              runtimeCredentials: {
                'single-ecs-1': {
                  username: 'root',
                  password: 'super-secret-password',
                },
              },
              singleInstanceConfig: {
                hostKey: 'single-ecs-1',
                imageDisplayName: 'Ubuntu 24.04 LTS',
                cpu: 2,
                memory: 2,
              },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('single-child-batch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '展开批次 single-child-batch' }));
    expect(await screen.findByText('single-child-01')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: '打包为镜像' })).toBeTruthy();
  });

  it.each([
    { quantity: 2, ips: [' 47.20.30.40 ', '47.20.30.41'], expectedBatchIp: '2 个公网 IP', expectedMemberIp: '47.20.30.40' },
    { quantity: 1, ips: ['47.20.30.42'], expectedBatchIp: '47.20.30.42', expectedMemberIp: '47.20.30.42' },
    { quantity: 2, ips: ['', '47.20.30.43'], expectedBatchIp: '47.20.30.43', expectedMemberIp: '暂无' },
    { quantity: 2, ips: ['', ''], expectedBatchIp: '暂无', expectedMemberIp: '暂无' },
  ])('summarizes unique public IPs for a history batch ($quantity, $expectedBatchIp)', async ({ quantity, ips, expectedBatchIp, expectedMemberIp }) => {
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [{
        batch: {
          id: 'summary-batch', name: 'history-batch-summary', imageDisplayName: 'Ubuntu 24.04 LTS',
          imageId: 'm-summary', platformImageAssetId: 'summary-asset', cpu: 2, memory: 4,
          systemDiskSize: 40, quantity, createdBy: 'admin',
          createdAt: '2026-07-08T09:00:00.000Z', expiresAt: '2026-07-10T12:00:00.000Z',
        },
        instances: ips.map((ip, index) => ({
          id: `summary-member-${index + 1}`, name: `summary-member-${index + 1}`,
          createdBy: 'admin', instanceMode: 'single', status: 'destroyed',
          accessEntry: ip ? { publicIp: ip } : null,
          singleInstanceConfig: { hostKey: 'summary-host', imageDisplayName: 'Ubuntu 24.04 LTS', cpu: 2, memory: 4 },
        })),
      }],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const batchRow = (await screen.findByText('history-batch-summary')).closest('tr')!;
    const headers = Array.from(batchRow.closest('table')!.tHead!.rows[0].cells, cell => cell.textContent);
    const value = (row: HTMLTableRowElement, label: string) => row.cells[headers.indexOf(label)]?.textContent;
    expect(batchRow.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe(`${quantity} 台`);
    expect(value(batchRow, '镜像 / 规格')).toBe('Ubuntu 24.04 LTS · 2核4G');
    expect(value(batchRow, '公网 IP')).toBe(expectedBatchIp);
    expect(batchRow.querySelector('td[data-column-id="status"] [data-slot="badge"]')?.textContent).toBe(`已销毁 · ${quantity}`);
    expect(within(batchRow).queryByText('批次实例')).toBeNull();

    fireEvent.click(within(batchRow).getByRole('button', { name: '展开批次 history-batch-summary' }));
    const firstMemberRow = (await screen.findByText('summary-member-1')).closest('tr')!;
    expect(value(firstMemberRow, '镜像 / 规格')).toBe('Ubuntu 24.04 LTS · 2核4G');
    expect(value(firstMemberRow, '公网 IP')).toBe(expectedMemberIp);
    expect(batchRow.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe(`${quantity} 台`);
  });

  it('portals batch child actions outside the clipped table', async () => {
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: 'single-child-batch',
            imageDisplayName: 'Ubuntu 24.04 LTS',
            imageId: 'm-123',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            quantity: 1,
            createdBy: 'admin',
            createdAt: '2026-07-08T09:00:00.000Z',
            expiresAt: '2026-07-10T12:00:00.000Z',
          },
          instances: [
            {
              id: 'single-1',
              name: 'single-child-01',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              accessEntry: { publicIp: '47.1.2.3' },
              runtimeCredentials: {
                'single-ecs-1': {
                  username: 'root',
                  password: 'super-secret-password',
                },
              },
              singleInstanceConfig: {
                hostKey: 'single-ecs-1',
                imageDisplayName: 'Ubuntu 24.04 LTS',
                cpu: 2,
                memory: 2,
              },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    fireEvent.click(await screen.findByRole('button', { name: '展开批次 single-child-batch' }));
    const moreActionsButton = await screen.findByRole('button', { name: '更多操作' });
    fireEvent.keyDown(moreActionsButton, { key: 'Enter' });
    const menu = await screen.findByRole('menu');
    expect(menu.closest('table')).toBeNull();
    expect(menu.closest('[data-slot="admin-data-table-frame"]')).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: '重启实例' })).toBeTruthy();
  });

  it('blocks create submit when the current cpu and memory pair is not exactly saleable', async () => {
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: false,
      matches: [],
      warning: '默认可用区暂无 2 核 / 2 G 的精确可售规格',
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await openCreateDialog();
    expect(await screen.findByText('当前暂无 2 核 / 2 G 的可用规格，请调整 CPU 或内存。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'blocked-lab' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu 24.04 LTS (m-123)' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2026-07-10T12:00' } });
    const submit = screen.getByRole('button', { name: '确认创建' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(submit);
    expect(launchSingleInstancesMock).not.toHaveBeenCalled();
  });

  it('only offers backend-valid row actions and derives history times from lifecycle jobs', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-running',
        name: 'running-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
      {
        id: 'single-create-failed',
        name: 'failed-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'create_failed',
        createdAt: '2026-07-08T10:00:00.000Z',
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
      {
        id: 'single-destroyed',
        name: 'history-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'destroyed',
        createdAt: '2026-07-08T08:00:00.000Z',
        accessEntry: { publicIp: '47.9.9.9' },
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 4,
          memory: 8,
        },
      },
      {
        id: 'single-destroy-failed',
        name: 'destroy-failed-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'destroy_failed',
        createdAt: '2026-07-08T11:00:00.000Z',
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 4,
        },
      },
    ]);
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: true,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 4, family: 'c6', generation: '6', architecture: 'x86' }],
      warning: null,
    });

    fetchProvisionJobsMock.mockResolvedValue([
      {
        id: 'job-create-running',
        rangeInstanceId: 'single-running',
        jobType: 'create',
        status: 'succeeded',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T09:05:00.000Z',
        finishedAt: '2026-07-08T09:08:00.000Z',
      },
      {
        id: 'job-create-history',
        rangeInstanceId: 'single-destroyed',
        jobType: 'create',
        status: 'succeeded',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T08:15:00.000Z',
        finishedAt: '2026-07-08T08:20:00.000Z',
      },
      {
        id: 'job-create-failed',
        rangeInstanceId: 'single-create-failed',
        jobType: 'create',
        status: 'failed',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T10:05:00.000Z',
        finishedAt: '2026-07-08T10:06:00.000Z',
      },
      {
        id: 'job-destroy-history',
        rangeInstanceId: 'single-destroyed',
        jobType: 'destroy',
        status: 'succeeded',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T10:40:00.000Z',
        finishedAt: '2026-07-08T10:50:00.000Z',
      },
    ]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('running-lab')).toBeTruthy();

    expect(screen.queryByRole('button', { name: '销毁实例' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开 VNC' })).toBeTruthy();
    fireEvent.keyDown(screen.getAllByRole('button', { name: '更多操作' })[0], { key: 'Enter' });
    expect(
      screen.getAllByRole('menuitem').map((item) => item.textContent),
    ).toEqual(['节省停机', '预约节省停机', '恢复开机', '查看启停任务', '修改回收时间', '重启实例', '打包为镜像', '销毁实例']);
    expect(screen.getByRole('menuitem', { name: '重启实例' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '重试创建' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '重试销毁' })).toBeNull();
    expect(screen.queryByText('failed-lab')).toBeNull();

    const destroyFailedRow = screen.getByText('destroy-failed-lab').closest('tr');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.keyDown(within(destroyFailedRow!).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: '重试销毁' })).toBeTruthy();
    expect(within(destroyFailedRow!).queryByRole('button', { name: '销毁实例' })).toBeNull();
    expect(within(destroyFailedRow!).queryByRole('button', { name: '删除记录' })).toBeNull();

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.mouseDown(screen.getByRole('tab', { name: '实例历史' }), { button: 0 });

    expect(await screen.findByText('history-lab')).toBeTruthy();
    expect(screen.getByText('failed-lab')).toBeTruthy();
    expect(within(screen.getByRole('table', { name: '实例历史' })).getByText('创建失败')).toBeTruthy();
    expect(screen.getByText('创建人')).toBeTruthy();
    expect(screen.getAllByText('admin').length).toBeGreaterThan(0);
    expect(screen.getByRole('columnheader', { name: '操作' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /导出/ }).length).toBeGreaterThan(0);
    expect(screen.getByText(formatCompactTimeRange('2026-07-08T08:15:00.000Z', '2026-07-08T10:50:00.000Z').display)).toBeTruthy();
    expect(screen.getByText(formatCompactTimeRange('2026-07-08T10:05:00.000Z', '2026-07-08T10:06:00.000Z').display)).toBeTruthy();
    expect(screen.getByText('2 小时 35 分钟')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '更多操作' })).toBeNull();
  });

  it('uses successful retry jobs as effective history lifecycle timestamps', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-destroyed',
        name: 'history-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'destroyed',
        createdAt: '2026-07-08T08:00:00.000Z',
        accessEntry: { publicIp: '47.9.9.9' },
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 4,
          memory: 8,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([
      {
        id: 'job-create-history',
        rangeInstanceId: 'single-destroyed',
        jobType: 'create',
        status: 'succeeded',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T08:15:00.000Z',
        finishedAt: '2026-07-08T08:20:00.000Z',
      },
      {
        id: 'job-create-retry-history',
        rangeInstanceId: 'single-destroyed',
        jobType: 'retry',
        status: 'succeeded',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T08:25:00.000Z',
        finishedAt: '2026-07-08T08:30:00.000Z',
      },
      {
        id: 'job-destroy-history',
        rangeInstanceId: 'single-destroyed',
        jobType: 'destroy',
        status: 'failed',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T10:40:00.000Z',
        finishedAt: '2026-07-08T10:45:00.000Z',
      },
      {
        id: 'job-destroy-retry-history',
        rangeInstanceId: 'single-destroyed',
        jobType: 'retry',
        status: 'succeeded',
        triggeredBy: 'admin',
        startedAt: '2026-07-08T10:46:00.000Z',
        finishedAt: '2026-07-08T10:50:00.000Z',
      },
    ]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    fireEvent.mouseDown(await screen.findByRole('tab', { name: '实例历史' }), { button: 0 });

    expect(await screen.findByText('history-lab')).toBeTruthy();
    expect(screen.getByText(formatCompactTimeRange('2026-07-08T08:25:00.000Z', '2026-07-08T10:50:00.000Z').display)).toBeTruthy();
    expect(screen.getByText('2 小时 25 分钟')).toBeTruthy();
    expect(screen.queryByText(formatCompactTimeRange('2026-07-08T08:15:00.000Z', '2026-07-08T10:45:00.000Z').display)).toBeNull();
  });

  it('keeps the history view selected when the url query requests it', async () => {
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-destroyed',
        name: 'history-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'destroyed',
        createdAt: '2026-07-08T08:00:00.000Z',
        accessEntry: { publicIp: '47.9.9.9' },
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 4,
          memory: 8,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('history-lab')).toBeTruthy();
    expect(screen.getByRole('tab', { name: '实例历史' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: '实例列表' }).getAttribute('aria-selected')).toBe('false');
  });

  it('filters active and history rows by instance name', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-running',
        name: 'alpha-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
      {
        id: 'single-destroying',
        name: 'beta-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'pending_destroy',
        createdAt: '2026-07-08T09:05:00.000Z',
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 4,
        },
      },
      {
        id: 'single-destroyed',
        name: 'archive-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'destroyed',
        createdAt: '2026-07-08T08:00:00.000Z',
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 4,
          memory: 8,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('alpha-lab')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '筛选实例名' }), { target: { value: 'beta' } });
    expect(screen.queryByText('alpha-lab')).toBeNull();
    expect(screen.getByText('beta-lab')).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole('tab', { name: '实例历史' }), { button: 0 });
    expect(screen.queryByText('archive-lab')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: '筛选实例名' }), { target: { value: 'archive' } });
    expect(await screen.findByText('archive-lab')).toBeTruthy();
    expect(screen.queryByText('beta-lab')).toBeNull();
  });

  it('reloads current rows and jobs after create succeeds', async () => {
    let fetchPhase: 'initial' | 'reloaded' = 'initial';

    fetchSingleInstancesMock.mockImplementation(async () =>
      fetchPhase === 'initial'
        ? []
        : [
            {
              id: 'single-reloaded',
              name: 'web-lab',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'creating',
              createdAt: '2026-07-08T09:00:00.000Z',
              singleInstanceConfig: {
                imageDisplayName: 'Ubuntu 24.04 LTS',
                cpu: 2,
                memory: 2,
              },
            },
          ],
    );
    fetchProvisionJobsMock.mockImplementation(async () =>
      fetchPhase === 'initial'
        ? []
        : [
            {
              id: 'job-create-reloaded',
              rangeInstanceId: 'single-reloaded',
              jobType: 'create',
              status: 'running',
              triggeredBy: 'admin',
              startedAt: '2026-07-08T09:01:00.000Z',
            },
          ],
    );
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: true,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, family: 'c6', generation: '6', architecture: 'x86' }],
      warning: null,
    });
    launchSingleInstancesMock.mockImplementation(async () => {
      fetchPhase = 'reloaded';
      return {
        instances: [{ id: 'single-pending', name: 'web-lab', createdBy: 'admin', instanceMode: 'single', status: 'pending_create' }],
      };
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await openCreateDialog();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'web-lab' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu 24.04 LTS (m-123)' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2026-07-10T12:00' } });
    await waitFor(() =>
      expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        2,
        2,
        'platform-image-1',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));

    await waitFor(() => expect(launchSingleInstancesMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fetchSingleInstancesMock.mock.calls.length).toBeGreaterThan(1));
    expect(fetchProvisionJobsMock.mock.calls.length).toBe(0);
    expect(await within(screen.getByRole('table', { name: '实例列表' })).findByText('创建中')).toBeTruthy();
    expect(screen.getByText('web-lab')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: '创建实例' })).toBeNull();
  });

  it('keeps current rows during a successful row-action refresh and revises the completed table body without triggeredBy', async () => {
    let currentStatus = 'running';
    let resolveReload:
      | ((value: {
          id: string;
          name: string;
          createdBy: string;
          instanceMode: string;
          status: string;
          createdAt: string;
          accessEntry: { publicIp: string };
          singleInstanceConfig: {
            imageDisplayName: string;
            cpu: number;
            memory: number;
          };
        }[]) => void)
      | undefined;
    let shouldDelayReload = false;

    function currentRows() {
      return [
        {
          id: 'single-running',
          name: 'running-lab',
          createdBy: 'admin',
          instanceMode: 'single',
          status: currentStatus,
          createdAt: '2026-07-08T09:00:00.000Z',
          accessEntry: { publicIp: '47.1.2.3' },
          singleInstanceConfig: {
            imageDisplayName: 'Ubuntu 24.04 LTS',
            cpu: 2,
            memory: 2,
          },
        },
      ];
    }

    fetchSingleInstancesMock.mockImplementation(() => {
      if (!shouldDelayReload) {
        return Promise.resolve(currentRows());
      }

      return new Promise((resolve) => {
        resolveReload = resolve;
      });
    });
    fetchProvisionJobsMock.mockImplementation(async () =>
      currentStatus === 'pending_destroy'
        ? [
            {
              id: 'job-destroy-reloaded',
              rangeInstanceId: 'single-running',
              jobType: 'destroy',
              status: 'running',
              triggeredBy: 'admin',
              startedAt: '2026-07-08T09:10:00.000Z',
            },
          ]
        : [],
    );
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    triggerSingleInstanceActionMock.mockImplementation(async () => {
      currentStatus = 'pending_destroy';
      shouldDelayReload = true;
      return { jobId: 'job-destroy-reloaded' };
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('running-lab')).toBeTruthy();
    const table = screen.getByRole('table', { name: '实例列表' });
    const initialTableBody = table.querySelector('tbody');
    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(await actionItem('销毁实例'));
    expect(triggerSingleInstanceActionMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));

    await waitFor(() =>
      expect(triggerSingleInstanceActionMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'single-running',
        'destroy',
        {},
      ),
    );

    await waitFor(() => {
      expect(resolveReload).toBeTypeOf('function');
      expect(within(table).getByText('running-lab')).toBeTruthy();
      expect(table.getAttribute('aria-busy')).toBe('true');
      expect(table.querySelector('tbody')).toBe(initialTableBody);
    });

    shouldDelayReload = false;
    resolveReload?.(currentRows());

    await waitFor(() => {
      expect(table.getAttribute('aria-busy')).toBeNull();
      expect(table.querySelector('tbody')).not.toBe(initialTableBody);
      expect(table.querySelector('tbody')?.className).toContain('admin-data-table-body-enter');
    });
  });

  it('submits only the visible single instance when the class filter splits a batch', async () => {
    singleSessionState.profile.role = 'admin';
    searchParamsState.value = 'owner=all&source=class';
    const members = [
      { id: 'class-entry', name: '学员训练机', source: 'class', status: 'running', instanceMode: 'single' },
      { id: 'private-entry', name: '私人测试机', source: 'private', status: 'running', instanceMode: 'single' },
    ];
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [{ batch: { id: 'original-mixed-batch', name: '混合批次', quantity: 2 }, instances: members }],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    triggerSingleInstanceActionMock.mockResolvedValue({ jobId: 'selected-only' });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('学员训练机');
    expect(screen.queryByText('私人测试机')).toBeNull();
    expect(screen.queryByRole('button', { name: '更多批次操作' })).toBeNull();
    fireEvent.click(await actionItem('销毁实例'));
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));
    await waitFor(() => expect(triggerSingleInstanceActionMock).toHaveBeenCalledTimes(1));
    expect(triggerSingleInstanceActionMock.mock.calls[0].slice(2)).toEqual(['class-entry', 'destroy', {}]);
    expect(destroySingleInstanceBatchMock).not.toHaveBeenCalled();
  });

  it('submits batch destroy without client actor fields', async () => {
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: 'web-lab-batch',
            imageDisplayName: 'Ubuntu 24.04 LTS',
            imageId: 'm-123',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            quantity: 2,
            createdBy: 'admin',
          },
          instances: [
            {
              id: 'single-1',
              name: 'web-lab-01',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              singleInstanceConfig: {
                hostKey: 'single-ecs-1',
                imageDisplayName: 'Ubuntu 24.04 LTS',
                cpu: 2,
                memory: 2,
              },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    destroySingleInstanceBatchMock.mockResolvedValue({ batchId: 'batch-1', jobCount: 2 });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('web-lab-batch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '展开批次 web-lab-batch' }));
    fireEvent.click(await actionItem('销毁整批', true));
    expect(destroySingleInstanceBatchMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁整批' }));

    await waitFor(() => {
      expect(destroySingleInstanceBatchMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'batch-1',
      );
    });
  });

  it('does not start a destroy when the confirmation dialog is dismissed', async () => {
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: 'confirm-lab',
            imageDisplayName: 'Ubuntu 24.04 LTS',
            imageId: 'm-123',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            quantity: 1,
            createdBy: 'admin',
            createdAt: '2026-07-08T09:00:00.000Z',
            expiresAt: '2026-07-10T12:00:00.000Z',
          },
          instances: [
            {
              id: 'single-1',
              name: 'confirm-lab-01',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              singleInstanceConfig: { imageDisplayName: 'Ubuntu 24.04 LTS', cpu: 2, memory: 2 },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('confirm-lab')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '展开批次 confirm-lab' }));
    fireEvent.click(await actionItem('销毁实例'));
    expect(triggerSingleInstanceActionMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认销毁' })).toBeNull();
    expect(triggerSingleInstanceActionMock).not.toHaveBeenCalled();
  });

  it('blocks weak passwords before submitting the launch request', async () => {
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu', enabled: true }] });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true,
      regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', warning: null,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, architecture: 'x86' }] });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await openCreateDialog();
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'weak-password-lab' } });
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: 'Ubuntu (m-123)' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'abcdefgh' } });
    await waitFor(() => expect(fetchInstanceTypeAvailabilityMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '确认创建' }));

    expect(await screen.findByText(/密码不符合阿里云 ECS 要求/)).toBeTruthy();
    expect(launchSingleInstancesMock).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '创建实例' })).toBeTruthy();
  });

  it('neutralizes spreadsheet formulas in exported batch credentials', async () => {
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: '=cmd|render',
            imageDisplayName: 'Ubuntu 24.04 LTS',
            imageId: 'm-1',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 2,
            systemDiskSize: 40,
            quantity: 1,
            createdBy: 'admin',
            createdAt: '2026-07-08T09:00:00.000Z',
            expiresAt: '2026-07-10T12:00:00.000Z',
          },
          instances: [
            {
              id: 'single-1',
              name: '+SUM(1)',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              accessEntry: { publicIp: '47.1.2.3' },
              runtimeCredentials: { 'single-ecs-1': { username: 'root', password: '=1+SUM(1)' } },
              singleInstanceConfig: { hostKey: 'single-ecs-1', imageDisplayName: 'Ubuntu 24.04 LTS', cpu: 2, memory: 2 },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('=cmd|render')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '导出' }));

    await waitFor(() => expect(createObjectUrlMock).toHaveBeenCalledTimes(1));

    const blob = createObjectUrlMock.mock.calls[0]?.[0] as Blob;
    const text = new TextDecoder().decode(await readBlobAsBytes(blob));
    expect(text).toContain("'+SUM(1)");
    expect(text).toContain("'=1+SUM(1)");
    expect(text).not.toContain('\n+SUM(1),');

    anchorClickSpy.mockRestore();
  });

  it('opens returned vnc url for open-vnc actions', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-running',
        name: 'running-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    openWindowMock.mockReturnValue(openedWindowState as unknown as Window);
    triggerSingleInstanceActionMock.mockResolvedValue({
      vncUrl: 'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?vncUrl=wss%3A%2F%2Fvnc.example.test&instanceId=i-instance-1&isWindows=false',
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('running-lab')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '打开 VNC' }));

    await waitFor(() =>
      expect(openWindowMock).toHaveBeenCalledWith(
        '',
        '_blank',
      ),
    );
    expect(openedWindowState.opener).toBeNull();
    await waitFor(() =>
      expect(openedWindowState.location.href).toBe(
        'https://g.alicdn.com/aliyun/ecs-console-vnc2/0.0.8/index.html?vncUrl=wss%3A%2F%2Fvnc.example.test&instanceId=i-instance-1&isWindows=false',
      ),
    );
  });

  it('exports batch instances as csv', async () => {
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'batch-1',
            name: 'windows-batch',
            imageDisplayName: 'Windows Server 2022',
            imageId: 'm-win-1',
            platformImageAssetId: 'platform-image-1',
            cpu: 2,
            memory: 4,
            systemDiskSize: 40,
            quantity: 2,
            createdBy: 'admin',
            createdAt: '2026-07-08T09:00:00.000Z',
            expiresAt: '2026-07-10T12:00:00.000Z',
          },
          instances: [
            {
              id: 'single-1',
              name: 'windows-lab-01',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              accessEntry: { publicIp: '47.1.2.3' },
              runtimeCredentials: {
                'single-ecs-1': {
                  username: 'root',
                  password: 'secret-1',
                },
              },
              singleInstanceConfig: {
                hostKey: 'single-ecs-1',
                imageDisplayName: 'Windows Server 2022',
                cpu: 2,
                memory: 4,
              },
            },
            {
              id: 'single-2',
              name: 'linux-lab-02',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'running',
              accessEntry: { publicIp: '47.1.2.4' },
              runtimeCredentials: {
                'single-ecs-1': {
                  username: 'root',
                  password: 'secret-2',
                },
              },
              singleInstanceConfig: {
                hostKey: 'single-ecs-1',
                imageDisplayName: 'Ubuntu 24.04 LTS',
                cpu: 2,
                memory: 4,
              },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-win-1', displayName: 'Windows Server 2022', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('windows-batch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '导出' }));

    await waitFor(() => expect(createObjectUrlMock).toHaveBeenCalledTimes(1));

    const blob = createObjectUrlMock.mock.calls[0]?.[0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    const csvBytes = await readBlobAsBytes(blob);
    expect([...csvBytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(csvBytes)).toBe(
      '实例名,公网 IP,账号,密码\nwindows-lab-01,47.1.2.3,Administrator,secret-1\nlinux-lab-02,47.1.2.4,root,secret-2',
    );
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith('blob:batch-export');

    anchorClickSpy.mockRestore();
  });

  it.each([false, true])('keeps an accepted pack-image action when the following refresh fails: %s', async refreshFails => {
    triggerSingleInstanceActionMock.mockResolvedValue({
      status: 'accepted',
      action: 'pack-image',
      imageReady: false,
    });
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-running',
        name: 'running-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        singleInstanceConfig: {
          hostName: 'running-host',
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('running-lab')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '打包为镜像' }));

    const dialog = screen.getByRole('dialog', { name: '打包为镜像' });
    expect((within(dialog).getByLabelText('镜像名') as HTMLInputElement).value).toBe('running-lab-snapshot');
    expect((within(dialog).getByLabelText('默认主机名') as HTMLInputElement).value).toBe('running-host');

    fireEvent.change(within(dialog).getByLabelText('镜像名'), { target: { value: 'custom-pack-image' } });
    fireEvent.change(within(dialog).getByLabelText('默认主机名'), { target: { value: 'custom-host' } });
    fireEvent.change(within(dialog).getByLabelText('默认密码'), { target: { value: 'Secret123!' } });
    fireEvent.change(within(dialog).getByLabelText('镜像备注'), { target: { value: 'snapshot note' } });
    if (refreshFails) fetchSingleInstancesMock.mockRejectedValue(new Error('read failed after accepted pack'));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认打包' }));

    await waitFor(() =>
      expect(triggerSingleInstanceActionMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'single-running',
        'pack-image',
        {
          displayName: 'custom-pack-image',
          defaultHostName: 'custom-host',
          defaultPassword: 'Secret123!',
          description: 'snapshot note',
        },
      ),
    );
    await screen.findByText('镜像打包任务已提交，镜像可用后会出现在我的镜像：custom-pack-image');
    if (refreshFails) await screen.findByText('镜像打包任务已受理，实例列表刷新失败。请刷新列表，不要重复打包。');
    expect(screen.queryByText('镜像打包失败，请稍后重试。')).toBeNull();
    expect(screen.queryByRole('dialog', { name: '打包为镜像' })).toBeNull();
    expect(triggerSingleInstanceActionMock).toHaveBeenCalledTimes(1);
  });

  it('shows the actual pack-image rejection inside the dialog without losing the requested name', async () => {
    fetchSingleInstancesMock.mockResolvedValue([{ id: 'single-running', name: 'gitlab', createdBy: 'admin', instanceMode: 'single', status: 'running',
      createdAt: '2026-07-08T09:00:00.000Z', singleInstanceConfig: { imageDisplayName: 'GitLab', cpu: 2, memory: 2 } }]);
    triggerSingleInstanceActionMock.mockRejectedValue(new AdminApiError(502, '阿里云明确拒绝镜像打包（Forbidden.RAM）'));
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('gitlab');
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '打包为镜像' }));
    const dialog = screen.getByRole('dialog', { name: '打包为镜像' });
    fireEvent.change(within(dialog).getByLabelText('镜像名'), { target: { value: '【亭训营】破茧-GitLab new' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认打包' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Forbidden.RAM');
    expect((within(dialog).getByLabelText('镜像名') as HTMLInputElement).value).toBe('【亭训营】破茧-GitLab new');
    expect(within(dialog).getByRole('button', { name: '确认打包' })).toHaveProperty('disabled', false);
    expect(triggerSingleInstanceActionMock).toHaveBeenCalledTimes(1);
  });

  it('shows masked credentials and copies only the password', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      { id: 'missing-password', name: '无密码实例', instanceMode: 'single', status: 'running', runtimeCredentials: {} },
      {
        id: 'single-running',
        name: 'running-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        runtimeCredentials: {
          'single-ecs-1': {
            username: 'root',
            password: 'super-secret-password',
          },
        },
        singleInstanceConfig: {
          hostKey: 'single-ecs-1',
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    writeTextMock.mockResolvedValue(undefined);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const table = await screen.findByRole('table', { name: '实例列表' });
    const credentialCell = within(table).getByRole('cell', { name: 'root / ******' });
    const missingPasswordRow = within(table).getByText('无密码实例').closest('tr')!;
    expect(within(missingPasswordRow).queryByRole('button', { name: '复制密码' })).toBeNull();
    const credentialValue = within(credentialCell).getByText('root / ******');
    expect(credentialValue.className).toContain('truncate');
    expect(screen.queryByText('root / super-secret-password')).toBeNull();

    const tableCopyButton = within(credentialCell).getByRole('button', { name: '复制密码' });
    expect(tableCopyButton.getAttribute('title')).toBe('复制密码');
    fireEvent.click(tableCopyButton);

    await waitFor(() => {
      expect(tableCopyButton.className).toContain('bg-primary');
      expect(tableCopyButton.getAttribute('title')).toBe('已复制密码');
    });

    const row = (await screen.findByText('running-lab')).closest('tr');
    expect(row).toBeTruthy();
    expect(within(row!).getByText('root / ******')).toBeTruthy();
    expect(within(row!).queryByText('root / super-secret-password')).toBeNull();

    fireEvent.click(within(row!).getByRole('button', { name: '复制密码' }));

    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith('super-secret-password'));
    await waitFor(() =>
      expect(within(row!).getByRole('button', { name: '复制密码' }).getAttribute('title')).toBe('已复制密码'),
    );
  });


  it('renders Administrator for windows credentials even when legacy runtime username is root', async () => {
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'windows-running',
        name: 'windows-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        runtimeCredentials: {
          'single-ecs-1': {
            username: 'root',
            password: 'super-secret-password',
          },
        },
        singleInstanceConfig: {
          hostKey: 'single-ecs-1',
          imageDisplayName: 'Windows Server 2022',
          cpu: 2,
          memory: 4,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Windows Server 2022', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const row = (await screen.findByText('windows-lab')).closest('tr');
    expect(row).toBeTruthy();
    expect(within(row!).getByText('Administrator / ******')).toBeTruthy();
    expect(within(row!).queryByText('root / ******')).toBeNull();
    expect(within(row!).queryByText('Administrator / super-secret-password')).toBeNull();
  });

  it('blocks duplicate row action clicks while a request is in flight', async () => {
    let resolveAction!: (value: { jobId: string }) => void;

    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'single-running',
        name: 'running-lab',
        createdBy: 'admin',
        instanceMode: 'single',
        status: 'running',
        createdAt: '2026-07-08T09:00:00.000Z',
        accessEntry: { publicIp: '47.1.2.3' },
        singleInstanceConfig: {
          imageDisplayName: 'Ubuntu 24.04 LTS',
          cpu: 2,
          memory: 2,
        },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
    triggerSingleInstanceActionMock.mockReturnValueOnce(new Promise<{ jobId: string }>(resolve => {
      resolveAction = resolve;
    }));

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('running-lab')).toBeTruthy();
    fireEvent.click(await actionItem('销毁实例'));
    const confirmButton = (await screen.findByRole('button', { name: '确认销毁' })) as HTMLButtonElement;
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);

    expect(triggerSingleInstanceActionMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((screen.getByRole('button', { name: '确认销毁' }) as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => resolveAction({ jobId: 'job-destroy-reloaded' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '确认销毁' })).toBeNull());
    await waitFor(() => expect(fetchSingleInstancesMock.mock.calls.length).toBeGreaterThan(1));
  });

  it('guards create flow when there are no enabled platform images', async () => {
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-disabled', imageId: 'm-disabled', displayName: 'Disabled image', enabled: false }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await openCreateDialog({ waitForImages: false });
    expect(await screen.findByText('请先前往镜像中心收录或启用平台镜像后，再创建实例。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '确认创建' })).toHaveProperty('disabled', true);
    expect(fetchInstanceTypeAvailabilityMock).not.toHaveBeenCalled();
  });

  it('opens the create dialog with a preselected platform image from the query string', async () => {
    searchParamsState.value = 'create=1&platformImageAssetId=platform-image-2';
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [
        { id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true },
        {
          id: 'platform-image-2',
          imageId: 'm-456',
          displayName: 'Debian 12',
          enabled: true,
          defaultHostName: 'packed-default-host',
        },
      ],
    });
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({
      cpu: 2,
      memory: 2,
      regionId: 'cn-hangzhou',
      zoneId: 'cn-hangzhou-h',
      exactAvailable: true,
      matches: [{ instanceTypeId: 'ecs.c6.large', cpu: 2, memoryGiB: 2, family: 'c6', generation: '6', architecture: 'x86' }],
      warning: null,
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('dialog', { name: '创建实例' })).toBeTruthy();
    expect((screen.getByLabelText('镜像') as HTMLInputElement).value).toBe('Debian 12 (m-456)');
    expect((screen.getByLabelText('主机名') as HTMLInputElement).value).toBe('packed-default-host');
  });

  it('does not show the no-platform-image warning before platform images finish loading', async () => {
    let resolveImages!: (value: { items: Array<{ id: string; imageId: string; displayName: string; enabled: boolean }> }) => void;

    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockImplementation(
      (_url, _token, view) => view === 'mine' ? Promise.resolve({ items: [] }) :
        new Promise((resolve) => {
          resolveImages = resolve;
        }),
    );

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await openCreateDialog({ waitForImages: false });
    expect(screen.queryByText('请先前往镜像中心收录或启用平台镜像后，再创建实例。')).toBeNull();

    resolveImages({
      items: [],
    });

    expect(await screen.findByText('请先前往镜像中心收录或启用平台镜像后，再创建实例。')).toBeTruthy();
  });

  it('does not flash 暂无实例 before the first instance payload resolves', async () => {
    let resolveInstances!: (value: []) => void;

    fetchSingleInstancesMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInstances = resolve;
        }),
    );
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('heading', { name: '实例管理' })).toBeTruthy();
    expect(screen.getByRole('status', { name: '正在加载实例列表' })).toBeTruthy();
    expect(screen.getByTestId('table-loading-row')).toBeTruthy();
    expect(screen.queryByText('暂无实例')).toBeNull();

    resolveInstances([]);

    expect(await screen.findByText('暂无实例')).toBeTruthy();
    expect(screen.queryByRole('status', { name: '正在加载实例列表' })).toBeNull();
  });
});


describe('single instance user-flow regressions', () => {
  beforeEach(() => {
    singleSessionState.profile = { id: 'fixture-user', username: 'fixture', role: 'user' };
    fetchSingleInstancesMock.mockReset();
    fetchPlatformImagesMock.mockReset();
    fetchInstanceTypeAvailabilityMock.mockReset();
    triggerSingleInstanceActionMock.mockReset();
    fetchProvisionJobsMock.mockResolvedValue([]);
    searchParamsState.value = '';
    vi.stubGlobal('ResizeObserver', ResizeObserverMock);
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('audit-ui: an old pack failure cannot navigate a new login to the login page', async () => {
    fetchSingleInstancesMock.mockResolvedValue([{ id: 'single-running', name: 'running-lab', instanceMode: 'single', status: 'running',
      createdAt: '2026-07-08T09:00:00Z', singleInstanceConfig: { hostName: 'fixture', imageDisplayName: 'Ubuntu', cpu: 2, memory: 2 } }]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });
    let rejectPack!: (error: Error) => void;
    triggerSingleInstanceActionMock.mockReturnValue(new Promise((_resolve, reject) => { rejectPack = reject; }));
    const view = render(<SingleInstancesScreen />);
    await screen.findByText('running-lab');
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '打包为镜像' }));
    fireEvent.click(screen.getByRole('button', { name: '确认打包' }));
    await waitFor(() => expect(triggerSingleInstanceActionMock).toHaveBeenCalledTimes(1));
    replaceMock.mockClear();
    singleSessionState.profile = { id: 'another-user', username: 'another', role: 'user' };
    view.rerender(<SingleInstancesScreen />);
    await act(async () => rejectPack(new AdminApiError(401)));
    expect(replaceMock).not.toHaveBeenCalledWith('/admin/login');
    expect(screen.queryByText('镜像打包失败，请稍后重试。')).toBeNull();
  });

  it.each(['user', 'admin'] as const)('audit-ui: %s can preselect a private image with separate caches and deduplicated options', async role => {
    singleSessionState.profile.role = role;
    searchParamsState.value = 'create=1&platformImageAssetId=owned-image';
    const publicImage = { id: 'shared-image', imageId: 'm-shared', displayName: 'Shared', enabled: true, visibility: 'platform' };
    const privateImage = { id: 'owned-image', imageId: 'm-private', displayName: 'Owned private', enabled: true, visibility: 'private' };
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockImplementation(async (_url, _token, view) => ({ items: view === 'mine' ? [publicImage, privateImage] : [publicImage] }));
    fetchInstanceTypeAvailabilityMock.mockResolvedValue({ cpu: 2, memory: 2, exactAvailable: true, matches: [] });
    let cache: ReturnType<typeof useAdminScreenCache>;
    function Probe() { cache = useAdminScreenCache(); return null; }
    render(<AdminScreenCacheProvider><Probe /><SingleInstancesScreen /></AdminScreenCacheProvider>);
    await screen.findByRole('dialog', { name: '创建实例' });
    expect(screen.getByLabelText('镜像')).toHaveProperty('value', 'Owned private (m-private)');
    expect(fetchPlatformImagesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'mine');
    expect(cache!.read<any>('http://localhost:3001', 'dev-admin-token', 'platform-images:platform')!.data.items).toEqual([publicImage]);
    expect(cache!.read<any>('http://localhost:3001', 'dev-admin-token', 'platform-images:mine')!.data.items).toEqual([publicImage, privateImage]);
    fireEvent.focus(screen.getByLabelText('镜像'));
    fireEvent.change(screen.getByLabelText('镜像'), { target: { value: '' } });
    await waitFor(() => expect(screen.getAllByRole('option', { name: /Shared/ })).toHaveLength(1));
    expect(screen.getAllByRole('option', { name: /Owned private/ })).toHaveLength(1);
  });

  it('audit-ui: packing invalidates an already fresh mine snapshot', async () => {
    fetchSingleInstancesMock.mockResolvedValue([{ id: 'single-running', name: 'running-lab', instanceMode: 'single', status: 'running',
      createdAt: '2026-07-08T09:00:00Z', singleInstanceConfig: { hostName: 'fixture', imageDisplayName: 'Ubuntu', cpu: 2, memory: 2 } }]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });
    triggerSingleInstanceActionMock.mockResolvedValue({ status: 'accepted', action: 'pack-image', imageReady: false });
    let cache: ReturnType<typeof useAdminScreenCache>;
    function Probe() { cache = useAdminScreenCache(); return null; }
    render(<AdminScreenCacheProvider><Probe /><SingleInstancesScreen /></AdminScreenCacheProvider>);
    await screen.findByText('running-lab');
    await act(async () => { await cache!.load('http://localhost:3001', 'dev-admin-token', 'image-center:mine', async () => ({ assets: [], jobs: [] })); });
    expect(cache!.read('http://localhost:3001', 'dev-admin-token', 'image-center:mine')?.isFresh).toBe(true);
    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '打包为镜像' }));
    fireEvent.click(screen.getByRole('button', { name: '确认打包' }));
    await waitFor(() => expect(triggerSingleInstanceActionMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(cache!.read('http://localhost:3001', 'dev-admin-token', 'image-center:mine')).toBeNull());
    expect(screen.queryByRole('dialog', { name: '打包为镜像' })).toBeNull();
  });

  it('merges OpenStack VM and standalone containers into one unified list without a standalone 容器实例 tab', async () => {
    singleSessionState.profile = { id: 'os-admin-1', username: 'os-admin', role: 'admin' };
    workspaceState.value = {
      workspace: {
        id: 'ws-os-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'ctx-os-1',
        contexts: [{ id: 'ctx-os-1', regionId: 'RegionOne' }],
        capabilities: { provisioning: true, containerSingle: true },
      },
    };
    fetchSingleInstancesMock.mockResolvedValue([
      {
        id: 'vm-os-1',
        name: 'OpenStack 靶机 VM',
        instanceMode: 'single',
        status: 'running',
        createdBy: 'os-admin',
        createdAt: '2026-12-15T08:00:00Z',
        expiresAt: '2100-01-01T00:00:00Z',
        singleInstanceConfig: { hostKey: 'h1', imageDisplayName: 'Ubuntu 24.04', cpu: 2, memory: 2 },
        accessEntry: { hostRole: 'h1', publicIp: '10.20.0.15', privateIp: '10.40.1.10', ssh: null },
      },
    ]);
    fetchOpenStackContainerLeasesMock.mockResolvedValue({
      items: [
        {
          id: 'lease-single-1',
          cloudWorkspaceId: 'ws-os-1',
          instanceId: 'ctr-dvwa-01',
          leaseKind: 'single_isolated',
          hostKey: 'host-1',
          ownerUserId: 'os-admin-1',
          ownerUsername: 'alice',
          status: 'active',
          deploymentDetails: {
            displayName: 'DVWA Web 靶机容器',
            image: 'registry.local/labs/dvwa:2.4',
            cpuLimit: 1,
            memoryLimitMb: 512,
            storageQuotaGb: 10,
          },
          externalAccess: { mode: 'http_proxy', containerPort: 80 },
          createdAt: '2026-12-15T09:00:00Z',
        },
        {
          id: 'lease-hybrid-skip',
          cloudWorkspaceId: 'ws-os-1',
          instanceId: 'range-ctr-ignored',
          leaseKind: 'range_hybrid',
          hostKey: 'host-1',
          ownerUserId: 'os-admin-1',
          ownerUsername: 'alice',
          status: 'active',
          deploymentDetails: { displayName: '编排内部容器不应混入', image: 'nginx:alpine' },
          externalAccess: { mode: 'none' },
          createdAt: '2026-12-15T09:30:00Z',
        },
      ],
    });
    issueOpenStackContainerProxySessionMock.mockResolvedValue({
      ok: true,
      instanceId: 'ctr-dvwa-01',
      proxyPath: '/container-proxy/ctr-dvwa-01/',
      // Even if a backend response ever included a cross-host URL, UI must open strictly same-origin.
      proxyUrl: 'https://127.0.0.1:8443/container-proxy/ctr-dvwa-01/',
      expiresAt: '2026-12-15T10:00:00Z',
    });

    render(<SingleInstancesScreen />);

    expect(await screen.findByText('DVWA Web 靶机容器')).toBeTruthy();
    expect(screen.getByText('OpenStack 靶机 VM')).toBeTruthy();
    // Hybrid range container must NOT be mixed into the single-instance list
    expect(screen.queryByText('编排内部容器不应混入')).toBeNull();
    // No standalone 容器实例 tab; list title stays 实例清单
    expect(screen.queryByRole('tab', { name: '容器实例' })).toBeNull();
    expect(screen.getByRole('tab', { name: '实例列表' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '实例历史' })).toBeTruthy();
    expect(screen.getByText('实例清单')).toBeTruthy();

    const table = screen.getByRole('table', { name: '实例列表' });
    const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody tr'));
    // Sorted by createdAt descending: container (09:00) appears before VM (08:00)
    expect(rows[0]?.textContent).toContain('DVWA Web 靶机容器');
    expect(rows[0]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 个');
    expect(within(rows[0]!).getByRole('button', { name: '展开容器 DVWA Web 靶机容器' }).getAttribute('aria-expanded')).toBe('false');
    expect(rows[0]?.textContent).toContain('容器');
    expect(rows[0]?.textContent).toContain('1C / 512MB / 10G');
    expect(rows[0]?.textContent).toContain('alice');
    expect(rows[0]?.querySelector('td[data-column-id="expires-at"]')?.textContent).toBe('—');
    expect(rows[0]?.querySelector('[data-slot="batch-status-badges"] [data-status="running"]')?.textContent).toBe('运行中 · 1');
    expect(rows[1]?.textContent).toContain('OpenStack 靶机 VM');
    expect(rows[1]?.textContent).toContain('VM');

    // Expanding container main row reveals 1:1 member subrow with uncounted status pill and terminal shortcut
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '展开容器 DVWA Web 靶机容器' }));
    expect(rows[0]?.getAttribute('data-expanded')).toBe('true');
    const containerMemberRow = table.querySelector<HTMLTableRowElement>('tbody tr[data-row-kind="member"][data-container-member-of="lease-single-1"]');
    expect(containerMemberRow).toBeTruthy();
    expect(containerMemberRow?.querySelector('td[data-column-id="name"]')?.textContent).toContain('ctr-dvwa-01');
    expect(containerMemberRow?.querySelector('td[data-column-id="type"]')?.textContent).toBe('容器');
    expect(containerMemberRow?.querySelector('td[data-column-id="image"]')?.textContent).toContain('registry.local/labs/dvwa:2.4');
    expect(containerMemberRow?.querySelector('td[data-column-id="image"]')?.textContent).toContain('1C / 512MB / 10G');
    expect(containerMemberRow?.querySelector('td[data-column-id="public-ip"]')?.textContent).toContain('HTTP 反代 :80');
    expect(containerMemberRow?.querySelector('td[data-column-id="public-ip"]')?.textContent).toContain('/container-proxy/ctr-dvwa-01/');
    expect(containerMemberRow?.querySelector('td[data-column-id="credentials"]')?.textContent).toContain('宿主机 host-1');
    expect(containerMemberRow?.querySelector('td[data-column-id="expires-at"]')?.textContent).toContain('创建 ');
    expect(containerMemberRow?.querySelector('td[data-column-id="created-by"]')?.textContent).toBe('alice');
    expect(containerMemberRow?.querySelector('td[data-column-id="status"] [data-status="running"]')?.textContent).toBe('运行中');
    expect(within(containerMemberRow!).getByRole('button', { name: '打开终端' })).toBeTruthy();

    // Collapse back to keep row index stable for action assertions
    fireEvent.click(within(rows[0]!).getByRole('button', { name: '收起容器 DVWA Web 靶机容器' }));
    expect(table.querySelector('tbody tr[data-container-member-of="lease-single-1"]')).toBeNull();

    // Container row keeps 2-control action budget: 访问服务 + 更多 (终端 inside 更多 menu)
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      expect(within(rows[0]!).queryByRole('button', { name: '终端' })).toBeNull();
      fireEvent.click(within(rows[0]!).getByRole('button', { name: '访问服务' }));
      await waitFor(() =>
        expect(issueOpenStackContainerProxySessionMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'ctr-dvwa-01'),
      );
      expect(openSpy).toHaveBeenCalledWith(
        new URL('/container-proxy/ctr-dvwa-01/', window.location.origin).toString(),
        '_blank',
        'noopener,noreferrer',
      );
      fireEvent.keyDown(within(rows[0]!).getByRole('button', { name: '更多操作 DVWA Web 靶机容器' }), { key: 'Enter' });
      expect(await screen.findByRole('menuitem', { name: '终端' })).toBeTruthy();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('streamlines OpenStack VM creation to Flavor picker without duplicate CPU/Memory/Disk or bottom spec preview, and supports unified container creation', async () => {
    singleSessionState.profile = { id: 'os-admin-1', username: 'os-admin', role: 'admin' };
    workspaceState.value = {
      workspace: {
        id: 'ws-os-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'ctx-os-1',
        contexts: [{ id: 'ctx-os-1', regionId: 'RegionOne' }],
        capabilities: { provisioning: true, containerSingle: true },
      },
    };
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [
        {
          id: 'os-img-1',
          provider: 'openstack',
          regionId: 'RegionOne',
          imageId: '660e8400-e29b-41d4-a716-446655440030',
          displayName: 'Ubuntu 24.04 OS',
          enabled: true,
        },
      ],
    });
    fetchOpenStackFlavorsMock.mockResolvedValue([
      { id: 'flv-16c32g', name: 'cr.16c32g', vcpus: 16, ram: 32768, disk: 100 },
      { id: 'flv-2c4g', name: 'cr.2c4g', vcpus: 2, ram: 4096, disk: 40 },
      { id: 'flv-4c16g', name: 'cr.4c16g', vcpus: 4, ram: 16384, disk: 60 },
      { id: 'flv-1c2g', name: 'cr.1c2g', vcpus: 1, ram: 2048, disk: 20 },
      { id: 'flv-8c16g', name: 'cr.8c16g', vcpus: 8, ram: 16384, disk: 80 },
      { id: 'flv-4c4g', name: 'cr.4c4g', vcpus: 4, ram: 4096, disk: 40 },
      { id: 'flv-1c1g', name: 'cr.1c1g', vcpus: 1, ram: 1024, disk: 10 },
      { id: 'flv-4c8g', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 },
      { id: 'flv-2c2g', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20 },
    ]);
    fetchOpenStackContainerImagesMock.mockResolvedValue({
      registryUrl: 'registry.local',
      items: [
        {
          id: 'cimg-1',
          cloudWorkspaceId: 'ws-os-1',
          registryUrl: 'registry.local',
          repository: 'labs/dvwa',
          tag: 'latest',
          imageReference: 'registry.local/labs/dvwa:latest',
          displayName: 'DVWA',
          sourceType: 'registry_sync',
          visibility: 'platform',
          createdAt: '2026-12-14T00:00:00Z',
          updatedAt: '2026-12-14T00:00:00Z',
        },
      ],
    });
    launchSingleInstancesMock.mockResolvedValue({ batch: { id: 'b-os-1' }, instances: [] });
    launchOpenStackSingleContainerMock.mockResolvedValue({ ok: true });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const dialog = await openCreateDialog();

    // Flavor selector is shown; duplicate CPU/Memory inputs are hidden; editable 磁盘大小 defaults to 20 G
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: 'OpenStack 规格' })).toBeTruthy());
    expect(within(dialog).queryByLabelText('CPU')).toBeNull();
    expect(within(dialog).queryByLabelText('内存')).toBeNull();
    const diskInput = within(dialog).getByLabelText('磁盘大小') as HTMLInputElement;
    expect(diskInput.value).toBe('20');
    // Bottom 部署规格 preview row is completely removed
    expect(within(dialog).queryByLabelText('部署规格')).toBeNull();

    // All 9 flavors are rendered in strict ascending order without rigid flavor-disk suffix
    fireEvent.click(within(dialog).getByRole('combobox', { name: 'OpenStack 规格' }));
    const optionTexts = screen.getAllByRole('option').map((el) => el.textContent?.trim() ?? '');
    expect(optionTexts).toEqual([
      'cr.1c1g · 1 vCPU / 1 GiB',
      'cr.1c2g · 1 vCPU / 2 GiB',
      'cr.2c2g · 2 vCPU / 2 GiB',
      'cr.2c4g · 2 vCPU / 4 GiB',
      'cr.4c4g · 4 vCPU / 4 GiB',
      'cr.4c8g · 4 vCPU / 8 GiB',
      'cr.4c16g · 4 vCPU / 16 GiB',
      'cr.8c16g · 8 vCPU / 16 GiB',
      'cr.16c32g · 16 vCPU / 32 GiB',
    ]);

    // Switching flavor to cr.4c8g keeps custom/default 20G disk instead of overwriting with flavor.disk
    fireEvent.click(screen.getByRole('option', { name: 'cr.4c8g · 4 vCPU / 8 GiB' }));
    expect((within(dialog).getByLabelText('磁盘大小') as HTMLInputElement).value).toBe('20');

    // Select cr.2c2g and customize system disk to 25 G (> flavor.disk 20 G)
    fireEvent.click(within(dialog).getByRole('combobox', { name: 'OpenStack 规格' }));
    fireEvent.click(screen.getByRole('option', { name: 'cr.2c2g · 2 vCPU / 2 GiB' }));
    fireEvent.change(within(dialog).getByLabelText('磁盘大小'), { target: { value: '25' } });

    fireEvent.change(within(dialog).getByLabelText('实例名'), { target: { value: 'os-vm-exact' } });
    fireEvent.change(within(dialog).getByLabelText('到期时间'), { target: { value: '2100-01-01T12:00' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认创建' }));

    await waitFor(() =>
      expect(launchSingleInstancesMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        expect.objectContaining({
          name: 'os-vm-exact',
          flavorName: 'cr.2c2g',
          cpu: 2,
          memory: 2,
          systemDiskSize: 25,
        }),
        expect.any(String),
      ),
    );

    // Re-open unified create dialog and switch to 容器 tab
    const dialog2 = await openCreateDialog();
    fireEvent.click(within(dialog2).getByRole('tab', { name: '容器' }));
    await waitFor(() => expect(within(dialog2).getByLabelText('容器实例名称')).toBeTruthy());
    fireEvent.change(within(dialog2).getByLabelText('容器实例名称'), { target: { value: 'web-ctr-demo' } });
    fireEvent.change(within(dialog2).getByLabelText('磁盘配额（GiB）'), { target: { value: '15' } });
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认启动容器' }));

    await waitFor(() =>
      expect(launchOpenStackSingleContainerMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        expect.objectContaining({
          node: expect.objectContaining({
            name: 'web-ctr-demo',
            image: 'registry.local/labs/dvwa:latest',
            storageQuotaGb: 15,
          }),
        }),
      ),
    );
  });

  it('closes create dialog immediately for async creating containers, counts 创建中 metric, polls to 运行中, and renders failed container error + destroy cleanup', async () => {
    singleSessionState.profile = { id: 'os-admin-1', username: 'os-admin', role: 'admin' };
    workspaceState.value = {
      workspace: {
        id: 'ws-os-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'ctx-os-1',
        contexts: [{ id: 'ctx-os-1', regionId: 'RegionOne' }],
        capabilities: { provisioning: true, containerSingle: true },
      },
    };
    fetchSingleInstancesMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({ items: [] });
    fetchOpenStackFlavorsMock.mockResolvedValue([]);
    fetchOpenStackContainerImagesMock.mockResolvedValue({
      registryUrl: 'https://registry:5000',
      items: [
        {
          id: 'cimg-alpine',
          cloudWorkspaceId: 'ws-os-1',
          registryUrl: 'https://registry:5000',
          repository: 'lab/alpine-web',
          tag: 'v1',
          imageReference: '10.37.129.2:5050/lab/alpine-web:v1',
          displayName: 'lab/alpine-web:v1',
          sourceType: 'registry_sync',
          visibility: 'platform',
          createdAt: '2026-12-15T00:00:00Z',
          updatedAt: '2026-12-15T00:00:00Z',
        },
      ],
    });

    const creatingLease = {
      id: 'lease-creating-1',
      cloudWorkspaceId: 'ws-os-1',
      instanceId: 'ctr-async-ui-1',
      leaseKind: 'single_isolated',
      hostKey: 'pending',
      ownerUserId: 'os-admin-1',
      ownerUsername: 'os-admin',
      status: 'creating',
      deploymentDetails: {
        displayName: 'Alpine 异步容器',
        image: '10.37.129.2:5050/lab/alpine-web:v1',
        cpuLimit: 1,
        memoryLimitMb: 512,
        storageQuotaGb: 10,
      },
      externalAccess: { mode: 'http_proxy', containerPort: 80 },
      createdAt: '2026-12-15T10:00:00Z',
    };
    const failedLease = {
      id: 'lease-failed-1',
      cloudWorkspaceId: 'ws-os-1',
      instanceId: 'ctr-failed-ui-1',
      leaseKind: 'single_isolated',
      hostKey: 'pending',
      ownerUserId: 'os-admin-1',
      ownerUsername: 'os-admin',
      status: 'failed',
      deploymentDetails: {
        displayName: '失败演示容器',
        image: '10.37.129.2:5050/lab/missing:v1',
        cpuLimit: 1,
        memoryLimitMb: 512,
        storageQuotaGb: 10,
        errorMessage: '拉取容器镜像失败（镜像不存在或仓库鉴权失败）：manifest unknown',
      },
      externalAccess: { mode: 'http_proxy', containerPort: 80 },
      createdAt: '2026-12-15T09:50:00Z',
    };

    let leaseCalls = 0;
    fetchOpenStackContainerLeasesMock.mockImplementation(async () => {
      leaseCalls += 1;
      if (leaseCalls === 1) {
        return { items: [failedLease] };
      }
      if (leaseCalls === 2) {
        return { items: [creatingLease, failedLease] };
      }
      return {
        items: [
          { ...creatingLease, status: 'active', hostKey: 'mac-lab-pool-single-001' },
          failedLease,
        ],
      };
    });
    launchOpenStackSingleContainerMock.mockResolvedValue({
      accepted: true,
      status: 'creating',
      instanceId: 'ctr-async-ui-1',
      leaseId: 'lease-creating-1',
      lease: creatingLease,
    });
    runOpenStackContainerActionMock.mockResolvedValue({ ok: true, status: 'released' });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" pollIntervalMs={60} />);

    // Failed container row shows 创建失败 · 1 badge, visible error reason, and direct 销毁容器 button
    expect(await screen.findByText('失败演示容器')).toBeTruthy();
    expect(screen.getByText(/拉取容器镜像失败（镜像不存在或仓库鉴权失败）/)).toBeTruthy();
    expect(document.querySelector('[data-status="create_failed"]')?.textContent).toBe('创建失败 · 1');

    // Launch new container asynchronously
    const dialog = await openCreateDialog({ waitForImages: false });
    fireEvent.click(within(dialog).getByRole('tab', { name: '容器' }));
    await waitFor(() => expect(within(dialog).getByLabelText('容器实例名称')).toBeTruthy());
    fireEvent.change(within(dialog).getByLabelText('容器实例名称'), { target: { value: 'Alpine 异步容器' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认启动容器' }));

    // Dialog closes immediately and row appears with 创建中 · 1 status
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Alpine 异步容器')).toBeTruthy();
    expect(document.querySelector('[data-status="creating"]')?.textContent).toBe('创建中 · 1');

    // Auto-polling converges 创建中 · 1 -> 运行中 · 1
    await waitFor(() => {
      const table = screen.getByRole('table', { name: '实例列表' });
      const firstRow = table.querySelector('tbody tr');
      expect(firstRow?.querySelector('[data-status="running"]')?.textContent).toBe('运行中 · 1');
    });

    // Clicking 销毁容器 on failed row opens confirm dialog and invokes destroy action
    const failedRow = Array.from(screen.getByRole('table', { name: '实例列表' }).querySelectorAll('tbody tr'))
      .find((row) => row.textContent?.includes('失败演示容器'));
    expect(failedRow).toBeTruthy();
    fireEvent.click(within(failedRow as HTMLElement).getByRole('button', { name: '销毁容器' }));
    const confirmDialog = await screen.findByRole('dialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认销毁' }));
    await waitFor(() =>
      expect(runOpenStackContainerActionMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'ctr-failed-ui-1',
        'destroy',
      ),
    );
  });

  it('unifies container history rows with VM batch rows: [1 个], 已销毁 · 1, expandable member subrow, and < 1 分钟 sub-minute duration', async () => {
    singleSessionState.profile = { id: 'os-admin-1', username: 'admin', role: 'admin' };
    workspaceState.value = {
      workspace: {
        id: 'ws-os-1',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'ctx-os-1',
        contexts: [{ id: 'ctx-os-1', regionId: 'RegionOne' }],
        capabilities: { provisioning: true, containerSingle: true },
      },
    };
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [
        {
          batch: {
            id: 'vm-batch-hist-1',
            name: '1111',
            platformImageAssetId: 'img-1',
            imageId: 'os-img-1',
            imageDisplayName: 'ubuntu-24.04-minimal-cloudimg-amd64',
            cpu: 2,
            memory: 2,
            systemDiskSize: 20,
            quantity: 1,
            createdBy: 'admin',
            createdAt: '2026-12-15T06:47:00.000Z',
            expiresAt: '2026-12-15T07:47:00.000Z',
          },
          instances: [
            {
              id: 'vm-hist-member-1',
              name: '1111-1',
              createdBy: 'admin',
              instanceMode: 'single',
              status: 'destroyed',
              createdAt: '2026-12-15T06:47:00.000Z',
              expiresAt: '2026-12-15T07:47:00.000Z',
              singleInstanceConfig: { imageDisplayName: 'ubuntu-24.04-minimal-cloudimg-amd64', cpu: 2, memory: 2 },
            },
          ],
        },
      ],
      standaloneInstances: [],
    });
    fetchOpenStackContainerLeasesMock.mockResolvedValue({
      items: [
        {
          id: 'lease-hist-submin',
          cloudWorkspaceId: 'ws-os-1',
          instanceId: 'ctr-badge-nowrap-01',
          leaseKind: 'single_isolated',
          hostKey: 'mac-lab-pool-001',
          ownerUserId: 'os-admin-1',
          ownerUsername: 'admin',
          status: 'released',
          deploymentDetails: {
            displayName: 'Badge Nowrap Check',
            image: '10.37.129.2:5050/lab/alpine-web:v1',
            cpuLimit: 1,
            memoryLimitMb: 512,
            storageQuotaGb: 10,
          },
          externalAccess: { mode: 'http_proxy', containerPort: 80, pathPrefix: '/container-proxy/ctr-badge-nowrap-01/' },
          createdAt: '2026-12-15T04:33:05.000Z',
          releasedAt: '2026-12-15T04:33:42.000Z',
        },
        {
          id: 'lease-hist-missing-end',
          cloudWorkspaceId: 'ws-os-1',
          instanceId: 'ctr-no-end-02',
          leaseKind: 'single_isolated',
          hostKey: 'mac-lab-pool-001',
          ownerUserId: 'os-admin-1',
          ownerUsername: 'admin',
          status: 'released',
          deploymentDetails: {
            displayName: 'Missing End Container',
            image: '10.37.129.2:5050/lab/alpine-web:v1',
          },
          externalAccess: { mode: 'none' },
          createdAt: '2026-12-15T04:00:00.000Z',
          releasedAt: null,
        },
      ],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('Badge Nowrap Check')).toBeTruthy();
    const table = screen.getByRole('table', { name: '实例历史' });
    const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody tr'));

    // Row 0: VM batch 1111
    expect(rows[0]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 台');
    expect(rows[0]?.querySelector('[data-slot="batch-status-badges"] [data-status="destroyed"]')?.textContent).toBe('已销毁 · 1');

    // Row 1: Container Badge Nowrap Check (37s duration -> < 1 分钟)
    const ctrRow = rows[1]!;
    expect(ctrRow.dataset.rowKind).toBe('container');
    expect(ctrRow.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 个');
    expect(ctrRow.querySelector('td[data-column-id="type"]')?.textContent).toBe('容器');
    expect(ctrRow.querySelector('td[data-column-id="duration"]')?.textContent).toBe('< 1 分钟');
    expect(ctrRow.querySelector('td[data-column-id="created-by"]')?.textContent).toBe('admin');
    expect(ctrRow.querySelector('[data-slot="batch-status-badges"] [data-status="destroyed"]')?.textContent).toBe('已销毁 · 1');

    // Row 2: Container missing end timestamp -> 暂无
    expect(rows[2]?.querySelector('td[data-column-id="duration"]')?.textContent).toBe('暂无');

    // Expand container history row -> subrow shows ctr ID, full image/quota, proxy path, < 1 分钟, single 已销毁 pill
    fireEvent.click(within(ctrRow).getByRole('button', { name: '展开容器 Badge Nowrap Check' }));
    const memberRow = table.querySelector<HTMLTableRowElement>('tbody tr[data-row-kind="member"][data-container-member-of="lease-hist-submin"]');
    expect(memberRow).toBeTruthy();
    expect(memberRow?.querySelector('td[data-column-id="name"]')?.textContent).toContain('ctr-badge-nowrap-01');
    expect(memberRow?.querySelector('td[data-column-id="type"]')?.textContent).toBe('容器');
    expect(memberRow?.querySelector('td[data-column-id="image"]')?.textContent).toContain('10.37.129.2:5050/lab/alpine-web:v1');
    expect(memberRow?.querySelector('td[data-column-id="image"]')?.textContent).toContain('1C / 512MB / 10G');
    expect(memberRow?.querySelector('td[data-column-id="public-ip"]')?.textContent).toContain('/container-proxy/ctr-badge-nowrap-01/');
    expect(memberRow?.querySelector('td[data-column-id="duration"]')?.textContent).toBe('< 1 分钟');
    expect(memberRow?.querySelector('td[data-column-id="created-by"]')?.textContent).toBe('admin');
    expect(memberRow?.querySelector('td[data-column-id="status"] [data-status="destroyed"]')?.textContent).toBe('已销毁');
    expect(memberRow?.querySelector('td[data-column-id="actions"]')?.textContent).toBe('—');
  });

  it('renders platform port mapping entries for VM and TCP container without leaking raw FIP, and submits extraMappedPorts on VM create', async () => {
    singleSessionState.profile = { id: 'os-admin-1', username: 'admin', role: 'admin' };
    searchParamsState.value = '';
    workspaceState.value = {
      workspace: {
        id: 'ws-os-pm',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'ctx-os-pm',
        contexts: [{ id: 'ctx-os-pm', regionId: 'RegionOne' }],
        capabilities: { provisioning: true, containerSingle: true, powerControl: true },
      },
    };
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [],
      standaloneInstances: [
        {
          id: 'os-vm-pm-1',
          name: 'mapped-ubuntu',
          instanceMode: 'single',
          cloudProvider: 'openstack',
          status: 'running',
          ownerUserId: 'os-admin-1',
          createdBy: 'admin',
          createdAt: '2026-12-15T06:00:00.000Z',
          expiresAt: '2026-12-16T06:00:00.000Z',
          accessMode: 'platform_port_mapping',
          targetAccessMode: 'platform_port_mapping',
          accessEntry: { publicIp: '10.37.129.55', privateIp: '192.168.10.5' },
          platformPortMappings: [
            {
              id: 'pm-vm-ssh',
              resourceType: 'single_vm',
              resourceId: 'os-vm-pm-1',
              nodeKey: 'single-ecs',
              label: 'SSH',
              protocol: 'tcp',
              publicHost: 'localhost',
              publicPort: 32001,
              targetPort: 22,
              accessAddress: 'localhost:32001',
            },
            {
              id: 'pm-vm-80',
              resourceType: 'single_vm',
              resourceId: 'os-vm-pm-1',
              nodeKey: 'single-ecs',
              label: 'TCP :80',
              protocol: 'tcp',
              publicHost: 'localhost',
              publicPort: 32002,
              targetPort: 80,
              accessAddress: 'localhost:32002',
            },
          ],
          singleInstanceConfig: {
            baseName: 'mapped-ubuntu',
            quantityIndex: 1,
            hostKey: 'single-ecs',
            hostName: 'mapped-ubuntu',
            platformImageAssetId: 'os-img-1',
            imageId: 'glance-1',
            imageDisplayName: 'Ubuntu 24.04',
            cpu: 2,
            memory: 2,
            systemDiskSize: 20,
          },
        },
      ],
    });
    fetchOpenStackContainerLeasesMock.mockResolvedValue({
      targetAccessMode: 'platform_port_mapping',
      items: [
        {
          id: 'lease-tcp-1',
          cloudWorkspaceId: 'ws-os-pm',
          instanceId: 'ctr-tcp-01',
          leaseKind: 'single_isolated',
          hostKey: 'mac-lab-pool-001',
          ownerUserId: 'os-admin-1',
          ownerUsername: 'admin',
          status: 'active',
          targetAccessMode: 'platform_port_mapping',
          deploymentDetails: { displayName: 'TCP Alpine', image: 'lab/alpine-web:v1', cpuLimit: 1, memoryLimitMb: 512, storageQuotaGb: 10 },
          externalAccess: { mode: 'tcp_port_forward', containerPort: 80, externalPort: 45000, hostFloatingIp: '10.37.129.66' },
          platformPortMappings: [
            {
              id: 'pm-ctr-tcp',
              resourceType: 'single_container',
              resourceId: 'lease-tcp-1',
              nodeKey: 'single-container',
              label: 'TCP :80',
              protocol: 'tcp',
              publicHost: 'localhost',
              publicPort: 32003,
              targetPort: 45000,
              accessAddress: 'localhost:32003',
            },
          ],
          createdAt: '2026-12-15T06:01:00.000Z',
        },
        {
          id: 'lease-http-1',
          cloudWorkspaceId: 'ws-os-pm',
          instanceId: 'ctr-http-01',
          leaseKind: 'single_isolated',
          hostKey: 'mac-lab-pool-001',
          ownerUserId: 'os-admin-1',
          ownerUsername: 'admin',
          status: 'active',
          targetAccessMode: 'platform_port_mapping',
          deploymentDetails: { displayName: 'HTTP Alpine', image: 'lab/alpine-web:v1', cpuLimit: 1, memoryLimitMb: 512, storageQuotaGb: 10 },
          externalAccess: { mode: 'http_proxy', containerPort: 80, pathPrefix: '/container-proxy/ctr-http-01/' },
          platformPortMappings: [],
          createdAt: '2026-12-15T06:02:00.000Z',
        },
      ],
    });
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'os-img-1', provider: 'openstack', imageId: 'glance-1', displayName: 'Ubuntu 24.04', enabled: true, tags: [], architecture: 'x86_64', minimumSystemDiskSize: 20 }],
    });
    fetchOpenStackFlavorsMock.mockResolvedValue([
      { id: 'flav-2c2g', name: 'cr.2c2g', vcpus: 2, ram: 2048, disk: 20 },
    ]);
    launchSingleInstancesMock.mockResolvedValue({ batch: null, instances: [] });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('mapped-ubuntu')).toBeTruthy();
    expect(screen.getByText('localhost:32001 (SSH)')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('localhost:32003 (TCP)')).toBeTruthy();
    expect(screen.getByText('HTTP 反代 :80')).toBeTruthy();
    expect(screen.queryByText(/10\.37\.129\.55/)).toBeNull();
    expect(screen.queryByText(/10\.37\.129\.66/)).toBeNull();

    // Open Create VM dialog -> verify compact extraMappedPorts input and submission payload
    await openCreateDialog();
    const extraPortsInput = await screen.findByLabelText('额外映射端口（可选）');
    fireEvent.change(screen.getByLabelText('实例名'), { target: { value: 'pm-test-vm' } });
    fireEvent.change(screen.getByLabelText('到期时间'), { target: { value: '2026-12-20T12:00' } });
    fireEvent.change(extraPortsInput, { target: { value: '80, 8080' } });
    fireEvent.submit(document.getElementById('single-instance-create-form')!);

    await waitFor(() =>
      expect(launchSingleInstancesMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          name: 'pm-test-vm',
          extraMappedPorts: [80, 8080],
        }),
        expect.any(String),
      ),
    );
  });

  it('hides 管理端口映射 when lacking range.instance.control or when non-admin views class teaching instance under RBAC enforce', async () => {
    singleSessionState.profile = {
      id: 'viewer-1',
      username: 'viewer',
      role: 'user',
      rbacMode: 'enforce',
      isPlatformManager: false,
      modules: ['range'],
      cloudWorkspaceId: 'ws-os-pm',
      permissions: ['module.range.access', 'range.instance.read', 'range.instance.read_all'],
      permissionGrants: [
        { scopeType: 'workspace', scopeId: 'ws-os-pm', permissions: ['module.range.access', 'range.instance.read', 'range.instance.read_all'] },
      ],
    } as never;
    searchParamsState.value = '';
    workspaceState.value = {
      workspace: {
        id: 'ws-os-pm',
        provider: 'openstack',
        isReadOnly: false,
        activeCloudAccountContextId: 'ctx-os-pm',
        contexts: [{ id: 'ctx-os-pm', regionId: 'RegionOne' }],
        capabilities: { provisioning: true, containerSingle: true, powerControl: true },
      },
    };
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [],
      standaloneInstances: [
        {
          id: 'os-vm-no-ctrl',
          name: 'no-ctrl-vm',
          instanceMode: 'single',
          cloudProvider: 'openstack',
          status: 'running',
          source: 'private',
          ownerUserId: 'viewer-1',
          createdBy: 'viewer',
          createdAt: '2026-12-15T06:00:00.000Z',
          expiresAt: '2026-12-16T06:00:00.000Z',
          accessMode: 'platform_port_mapping',
          targetAccessMode: 'platform_port_mapping',
          platformPortMappings: [
            {
              id: 'pm-1',
              resourceType: 'single_vm',
              resourceId: 'os-vm-no-ctrl',
              nodeKey: 'single-ecs',
              label: 'SSH',
              protocol: 'tcp',
              publicHost: 'localhost',
              publicPort: 32001,
              targetPort: 22,
              accessAddress: 'localhost:32001',
            },
          ],
          singleInstanceConfig: {
            baseName: 'no-ctrl-vm',
            quantityIndex: 1,
            hostKey: 'single-ecs',
            hostName: 'no-ctrl-vm',
            platformImageAssetId: 'os-img-1',
            imageId: 'glance-1',
            imageDisplayName: 'Ubuntu 24.04',
            cpu: 2,
            memory: 2,
            systemDiskSize: 20,
          },
        },
      ],
    });
    fetchOpenStackContainerLeasesMock.mockResolvedValue({ targetAccessMode: 'platform_port_mapping', items: [] });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    expect(await screen.findByText('no-ctrl-vm')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /更多/ })).toBeNull();
    expect(screen.queryByText('管理端口映射')).toBeNull();
  });
});
