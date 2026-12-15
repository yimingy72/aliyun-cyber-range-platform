import React from 'react';
import { formatCompactTimeRange } from '@/lib/range-instance-batches';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  fetchSingleInstancesMock,
  fetchProvisionJobsMock,
  fetchPlatformImagesMock,
  fetchInstanceTypeAvailabilityMock,
  fetchOpenStackContainerLeasesMock,
  launchSingleInstancesMock,
  destroySingleInstanceBatchMock,
  triggerSingleInstanceActionMock,
} = vi.hoisted(() => ({
  fetchSingleInstancesMock: vi.fn(),
  fetchProvisionJobsMock: vi.fn(),
  fetchPlatformImagesMock: vi.fn(),
  fetchInstanceTypeAvailabilityMock: vi.fn(),
  fetchOpenStackContainerLeasesMock: vi.fn(),
  launchSingleInstancesMock: vi.fn(),
  destroySingleInstanceBatchMock: vi.fn(),
  triggerSingleInstanceActionMock: vi.fn(),
}));

const workspaceState = vi.hoisted(() => ({ value: null as null | { workspace: Record<string, unknown> } }));

const { adminSession, replaceMock, router, searchParamsState } = vi.hoisted(() => {
  const replace = vi.fn();

  return {
    adminSession: {
      token: 'dev-admin-token',
      profile: { id: 'admin', username: 'admin', role: 'admin' },
      isReady: true,
      login: vi.fn(),
      logout: vi.fn(),
    },
    replaceMock: replace,
    router: { replace },
    searchParamsState: { value: '' },
  };
});

const routeState = vi.hoisted(() => ({ active: true }));
vi.mock('./admin-page-cache', () => ({
  useAdminRouteIsActive: () => routeState.active,
  ReadAdminRouteQuery: ({ children }: { children: (query: URLSearchParams) => import('react').ReactNode }) => children(new URLSearchParams(searchParamsState.value)),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(searchParamsState.value),
}));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => adminSession,
}));

vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => workspaceState.value,
}));

vi.mock('../../lib/admin-api', () => ({
  AdminApiError: class AdminApiError extends Error {
    constructor(
      readonly status: number,
      message = `Admin API request failed with status ${status}`,
    ) {
      super(message);
    }
  },
  fetchSingleInstances: fetchSingleInstancesMock,
  fetchProvisionJobs: fetchProvisionJobsMock,
  fetchPlatformImages: fetchPlatformImagesMock,
  fetchInstanceTypeAvailability: fetchInstanceTypeAvailabilityMock,
  fetchOpenStackContainerLeases: fetchOpenStackContainerLeasesMock,
  launchSingleInstances: launchSingleInstancesMock,
  destroySingleInstanceBatch: destroySingleInstanceBatchMock,
  triggerSingleInstanceAction: triggerSingleInstanceActionMock,
}));

import { SingleInstancesScreen } from './single-instances-screen';

function capturePolling(...delays: number[]) {
  const browser: Window = window;
  const setInterval = browser.setInterval.bind(browser);
  const polls: Array<() => void> = [];
  const interval = vi.spyOn(browser, 'setInterval').mockImplementation((callback, delay, ...args) => {
    if (typeof callback === 'function' && delay !== undefined && delays.includes(delay)) {
      polls.push(() => callback(...args));
      return -polls.length;
    }
    return setInterval(callback, delay, ...args);
  });
  return { interval, polls };
}

function createDeferred<T>() {
  let resolve: (value: T) => void;
  let reject: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return { promise, reject: reject!, resolve: resolve! };
}

const activeInstance = {
  id: 'single-active-1',
  name: 'web-lab-01',
  createdBy: 'admin',
  instanceMode: 'single' as const,
  status: 'running',
  createdAt: '2026-07-08T09:00:00.000Z',
  expiresAt: '2026-07-10T12:00:00.000Z',
  accessEntry: { publicIp: '47.1.2.3' },
  runtimeCredentials: {
    'single-ecs-1': {
      username: 'root',
      password: 'secret',
    },
  },
  singleInstanceConfig: {
    hostKey: 'single-ecs-1',
    imageDisplayName: 'Ubuntu 24.04 LTS',
    cpu: 2,
    memory: 2,
  },
};

const historyBatch = {
  batch: {
    id: 'history-batch-1',
    name: 'history-batch',
    platformImageAssetId: 'platform-image-1',
    imageId: 'm-123',
    imageDisplayName: 'Ubuntu 24.04 LTS',
    cpu: 2,
    memory: 2,
    systemDiskSize: 40,
    quantity: 1,
    createdBy: 'admin',
    createdAt: '2026-07-28T20:51:28.000Z',
    expiresAt: '2026-07-28T23:59:00.000Z',
  },
  instances: [
    {
      ...activeInstance,
      id: 'single-history-1',
      name: 'history-instance-1',
      status: 'destroyed',
      createdAt: '2026-07-28T20:51:28.000Z',
    },
  ],
};

describe('SingleInstancesScreen list states', () => {
  beforeEach(() => {
    fetchSingleInstancesMock.mockReset();
    fetchProvisionJobsMock.mockReset();
    fetchPlatformImagesMock.mockReset();
    fetchInstanceTypeAvailabilityMock.mockReset();
    fetchOpenStackContainerLeasesMock.mockReset().mockResolvedValue({ items: [] });
    launchSingleInstancesMock.mockReset();
    destroySingleInstanceBatchMock.mockReset();
    triggerSingleInstanceActionMock.mockReset();
    replaceMock.mockReset();
    workspaceState.value = null;
    searchParamsState.value = '';
    routeState.active = true;
    fetchProvisionJobsMock.mockResolvedValue([]);
    fetchPlatformImagesMock.mockResolvedValue({
      items: [{ id: 'platform-image-1', imageId: 'm-123', displayName: 'Ubuntu 24.04 LTS', enabled: true }],
    });
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.platformTheme;
    vi.restoreAllMocks();
  });

  it.each(['cel', 'data-dense'])('keeps the history URL view and its table frame during first load in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    const pendingHistory = createDeferred<unknown>();
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockReturnValue(pendingHistory.promise);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const heading = await screen.findByRole('heading', { level: 1, name: '实例管理' });

    expect(heading.closest('[data-slot="admin-page-header"]')).toBeTruthy();
    expect(heading.closest('.admin-workbench-surface')).toBeTruthy();
    const createButton = screen.getByRole('button', { name: '创建实例' });
    expect(createButton.closest('[data-testid="admin-list-toolbar-view-action"]')).toBeNull();
    expect(createButton.closest('[data-slot="admin-page-header-actions"]')).toBeTruthy();
    expect(await screen.findByRole('tab', { name: '实例历史', selected: true })).toBeTruthy();
    expect(screen.getByRole('table', { name: '实例历史' })).toBeTruthy();
    expect(screen.getByText('起止时间')).toBeTruthy();
    expect(screen.getByRole('status', { name: '正在加载实例历史' })).toBeTruthy();
    expect(fetchSingleInstancesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', { view: 'history', historyJobs: true });
    expect(replaceStateSpy).not.toHaveBeenCalled();

    await act(async () => {
      pendingHistory.resolve([]);
    });

    expect(await screen.findByText('暂无实例历史')).toBeTruthy();
  });

  it('aligns every historical batch value with its matching header', async () => {
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [historyBatch],
      standaloneInstances: [],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('history-batch');

    const table = screen.getByRole('table', { name: '实例历史' });
    const headers = Array.from(table.querySelectorAll('thead th')).map((header) => header.textContent?.trim());
    const batchCells = Array.from(table.querySelector('tbody tr')?.querySelectorAll('td') ?? []);
    const cellFor = (header: string) => batchCells[headers.indexOf(header)]?.textContent?.trim();

    expect(headers).toEqual(['实例 / 批次', '类型', '镜像 / 规格', '公网 IP', '起止时间', '运行时长', '创建人', '状态', '操作']);
    expect(batchCells).toHaveLength(headers.length);
    expect(batchCells[0]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 台');
    expect(cellFor('类型')).toBe('VM');
    expect(cellFor('镜像 / 规格')).toBe('Ubuntu 24.04 LTS · 2核2G');
    expect(cellFor('公网 IP')).toBe('47.1.2.3');
    expect(batchCells[headers.indexOf('状态')]?.querySelector('[data-slot="badge"]')?.textContent).toBe('已销毁 · 1');
    expect(cellFor('起止时间')).toBe(formatCompactTimeRange(historyBatch.batch.createdAt, historyBatch.batch.expiresAt).display);
    expect(cellFor('运行时长')).toContain('3 小时');
    expect(cellFor('创建人')).toBe('admin');

    fireEvent.click(within(table).getByRole('button', { name: '展开批次 history-batch' }));
    const memberRow = (await screen.findByText('history-instance-1')).closest('tr')!;
    const memberActionsCell = memberRow.querySelector<HTMLTableCellElement>('td[data-column-id="actions"]')!;
    expect(memberActionsCell.querySelector('[data-slot="instance-history-actions"]')?.className).toContain('flex-nowrap!');
    expect(within(memberActionsCell).getByRole('button', { name: '复制密码' })).toBeTruthy();
    expect(within(memberActionsCell).getByRole('button', { name: '导出实例 history-instance-1' })).toBeTruthy();
    expect(memberActionsCell.textContent).not.toContain('root /');
  });

  it('omits batch spec when members have mixed specs and renders uniform status badges with mixed standalone alignment', async () => {
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [{
        ...historyBatch,
        batch: { ...historyBatch.batch, id: 'mixed-batch', name: '混合规格批次', quantity: 2 },
        instances: [
          { ...activeInstance, id: 'mix-1', name: 'mix-1', status: 'destroyed', singleInstanceConfig: { hostKey: 'h1', imageDisplayName: 'Ubuntu 24.04 LTS', cpu: 2, memory: 4 } },
          { ...activeInstance, id: 'mix-2', name: 'mix-2', status: 'create_failed', singleInstanceConfig: { hostKey: 'h2', imageDisplayName: 'Ubuntu 24.04 LTS', cpu: 4, memory: 8 } },
        ],
      }],
      standaloneInstances: [
        { ...activeInstance, id: 'solo-history', name: '独立历史单机', status: 'destroyed' },
      ],
    });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const batchRow = (await screen.findByText('混合规格批次', { selector: 'strong' })).closest('tr')!;
    expect(batchRow.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('2 台');
    expect(batchRow.querySelector('td[data-column-id="image"]')?.textContent).toBe('Ubuntu 24.04 LTS');
    expect(Array.from(batchRow.querySelectorAll('td[data-column-id="status"] [data-slot="badge"]'), node => node.textContent)).toEqual([
      '已销毁 · 1',
      '创建失败 · 1',
    ]);

    const soloRow = screen.getByText('独立历史单机').closest('tr')!;
    expect(soloRow.querySelector('td[data-column-id="name"] [aria-hidden="true"]')).toBeTruthy();
    expect(soloRow.querySelector('td[data-column-id="status"] [data-slot="badge"]')?.textContent).toBe('已销毁');
  });

  it('retains status, time and actions in narrow history rows, avoids nested member toggles, and expands batch fields without repeating name', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(345);
    searchParamsState.value = 'view=history';
    fetchSingleInstancesMock.mockResolvedValue({ batches: [historyBatch], standaloneInstances: [] });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const row = (await screen.findByText('history-batch')).closest('tr')!;
    expect(Array.from(row.cells, cell => cell.dataset.columnId)).toEqual(['name', 'status', 'actions']);
    expect(row.cells[0].textContent).toContain(formatCompactTimeRange(historyBatch.batch.createdAt, historyBatch.batch.expiresAt).display);
    expect(row.cells[1].textContent).toContain('已销毁 · 1');
    expect(within(row).getByRole('button', { name: '导出批次 history-batch' })).toBeTruthy();
    const toggle = within(row).getByRole('button', { name: '展开字段 history-batch' });
    expect(toggle.textContent).not.toContain('更多信息');
    fireEvent.click(toggle);
    const detailsRow = screen.getByText('47.1.2.3').closest('tr')!;
    expect(detailsRow.querySelector('td')?.colSpan).toBe(3);
    expect(detailsRow.textContent).not.toContain('实例 / 批次');
    fireEvent.click(within(row).getByRole('button', { name: '收起字段 history-batch' }));
    expect(screen.queryByText('47.1.2.3')).toBeNull();

    fireEvent.click(within(row).getByRole('button', { name: '展开批次 history-batch' }));
    const memberRow = screen.getByText('history-instance-1').closest('tr')!;
    expect(memberRow.dataset.rowKind).toBe('member');
    expect(memberRow.querySelector('[data-instance-details]')).toBeNull();
    expect(memberRow.querySelector('[data-instance-inline-meta]')?.textContent).toContain('47.1.2.3');
  });

  it.each(['cel', 'data-dense'])('shows all active single-instance columns at 1440px container width without folding in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(theme === 'cel' ? 1159 : 1203);
    fetchSingleInstancesMock.mockResolvedValue([activeInstance]);
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const row = (await screen.findByText('web-lab-01')).closest('tr')!;
    const table = screen.getByRole('table', { name: '实例列表' });
    expect(Array.from(table.querySelectorAll('thead th'), th => th.textContent?.trim())).toEqual([
      '实例 / 批次', '类型', '镜像 / 规格', '公网 IP', '账号 / 密码', '到期时间', '创建人', '状态', '操作',
    ]);
    expect(row.cells).toHaveLength(9);
    expect(row.querySelector('[data-instance-details]')).toBeNull();
    expect(row.querySelector('td[data-column-id="image"]')?.textContent).toBe('Ubuntu 24.04 LTS · 2核2G');
    expect(row.textContent).toContain('admin');
  });

  it('does not duplicate batch-level created-at inline onto member rows when member fields are already visible at 1280px', async () => {
    document.documentElement.dataset.platformTheme = 'cel';
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(999);
    fetchSingleInstancesMock.mockResolvedValue({
      batches: [{
        ...historyBatch,
        batch: { ...historyBatch.batch, id: 'active-batch-1', name: 'active-batch' },
        instances: [{ ...activeInstance, id: 'member-1', name: 'active-batch-1' }],
      }],
      standaloneInstances: [],
    });
    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);
    fireEvent.click(await screen.findByRole('button', { name: '展开批次 active-batch' }));
    const memberRow = screen.getByText('active-batch-1').closest('tr')!;
    expect(memberRow.dataset.rowKind).toBe('member');
    expect(memberRow.querySelector('[data-instance-details]')).toBeNull();
    expect(memberRow.querySelector('[data-instance-inline-meta]')).toBeNull();
  });

  it('renders an active-list error inside the table body and retries in place', async () => {
    fetchSingleInstancesMock
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce([activeInstance]);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('实例管理数据加载失败，请稍后重试。')).toBeTruthy();
    const table = screen.getByRole('table', { name: '实例列表' });

    expect(table).toBeTruthy();
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="actions"]')?.style.width).toBe('var(--instance-actions-width, 11rem)');
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));

    expect(await screen.findByText('web-lab-01')).toBeTruthy();
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(2);
  });

  it('shows a history table skeleton immediately when switching away from a loaded active view', async () => {
    const pendingHistory = createDeferred<unknown>();
    fetchSingleInstancesMock
      .mockResolvedValueOnce([activeInstance])
      .mockReturnValueOnce(pendingHistory.promise);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('web-lab-01')).toBeTruthy();
    const historyTab = screen.getByRole('tab', { name: '实例历史' });
    flushSync(() => {
      fireEvent.mouseDown(historyTab, { button: 0 });
    });

    expect(screen.getByRole('tab', { name: '实例历史', selected: true })).toBeTruthy();
    expect(screen.getByRole('table', { name: '实例历史' })).toBeTruthy();
    expect(screen.getByRole('status', { name: '正在加载实例历史' })).toBeTruthy();
    expect(screen.queryByText('暂无实例历史')).toBeNull();

    await waitFor(() => {
      expect(fetchSingleInstancesMock).toHaveBeenLastCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        { view: 'history', historyJobs: true },
      );
    });

    await act(async () => {
      pendingHistory.resolve([]);
    });
  });

  it('silently polls changing instances without replaying unchanged rows or overlapping requests', async () => {
    const pendingRefresh = createDeferred<unknown>();
    const { polls } = capturePolling(100);
    fetchSingleInstancesMock
      .mockResolvedValueOnce([{ ...activeInstance, status: 'creating' }])
      .mockReturnValueOnce(pendingRefresh.promise);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" pollIntervalMs={100} />);

    expect(await screen.findByText('web-lab-01')).toBeTruthy();

    await waitFor(() => {
      expect(polls).toHaveLength(1);
    });
    act(() => {
      polls.at(-1)?.();
    });

    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(2);
    const table = screen.getByRole('table', { name: '实例列表' });
    const originalBody = table.querySelector('tbody');
    expect(table.getAttribute('aria-busy')).toBeNull();
    expect(screen.getByText('web-lab-01')).toBeTruthy();
    act(() => { polls.at(-1)?.(); });
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      pendingRefresh.resolve([{ ...activeInstance, status: 'creating' }]);
    });
    expect(table.querySelector('tbody')).toBe(originalBody);
  });

  it('does not schedule empty-list polling and uses a quiet minute interval for stable instances', async () => {
    const interval = vi.spyOn(window, 'setInterval');
    fetchSingleInstancesMock.mockResolvedValue([]);
    const empty = render(<SingleInstancesScreen pollIntervalMs={100} />);
    await screen.findByText('暂无实例');
    expect(interval.mock.calls.filter(([, delay]) => delay === 100 || delay === 60_000)).toHaveLength(0);
    empty.unmount();

    fetchSingleInstancesMock.mockResolvedValue([activeInstance]);
    render(<SingleInstancesScreen pollIntervalMs={100} />);
    await screen.findByText('web-lab-01');
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
  });

  it('stops rapid polling after a job finishes and pauses when the browser tab or route is hidden', async () => {
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const { interval, polls } = capturePolling(100, 60_000);
    const clearInterval = vi.spyOn(window, 'clearInterval');
    fetchSingleInstancesMock.mockResolvedValueOnce([{ ...activeInstance, status: 'creating' }]).mockResolvedValue([activeInstance]);
    const view = render(<SingleInstancesScreen pollIntervalMs={100} />);
    await screen.findByText('web-lab-01');
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 100);
    await act(async () => { polls.at(-1)?.(); });
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
    expect(await within(screen.getByRole('table', { name: '实例列表' })).findByText('运行中')).toBeTruthy();

    hidden = true;
    fireEvent(document, new Event('visibilitychange'));
    expect(clearInterval).toHaveBeenLastCalledWith(-2);
    act(() => { polls.at(-1)?.(); });
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(2);
    hidden = false;
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(3);
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 60_000);

    routeState.active = false;
    view.rerender(<SingleInstancesScreen pollIntervalMs={100} />);
    expect(clearInterval).toHaveBeenLastCalledWith(-3);
    fireEvent.focus(window);
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(3);
  });

  it('adds an in-table retryable error row ahead of retained rows when revalidation fails', async () => {
    const failedRefresh = createDeferred<unknown>();
    const { polls } = capturePolling(100);
    fetchSingleInstancesMock
      .mockResolvedValueOnce([{ ...activeInstance, status: 'creating' }])
      .mockReturnValueOnce(failedRefresh.promise)
      .mockResolvedValueOnce([activeInstance]);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" pollIntervalMs={100} />);

    expect(await screen.findByText('web-lab-01')).toBeTruthy();
    await waitFor(() => {
      expect(polls).toHaveLength(1);
    });
    act(() => {
      polls.at(-1)?.();
    });
    await act(async () => {
      failedRefresh.reject(new Error('network unavailable'));
    });

    const table = screen.getByRole('table', { name: '实例列表' });
    const errorNotice = await screen.findByRole('alert');
    expect(errorNotice.textContent).toContain('正在显示上次成功加载的数据。');
    const errorRow = errorNotice.closest('tr');

    expect(errorRow).toBeTruthy();
    expect(table.querySelector('tbody tr')?.textContent).toContain('实例管理数据加载失败，请稍后重试。');
    expect(errorRow?.querySelector('td')?.getAttribute('colspan')).toBe(String(table.querySelectorAll('thead th').length));
    expect(screen.getByText('web-lab-01')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await waitFor(() => {
      expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(3);
    });
  });

  it('keeps the in-table retry affordance above an empty search result when revalidation fails', async () => {
    const failedRefresh = createDeferred<unknown>();
    const { polls } = capturePolling(100);
    fetchSingleInstancesMock
      .mockResolvedValueOnce([{ ...activeInstance, status: 'creating' }])
      .mockReturnValueOnce(failedRefresh.promise)
      .mockResolvedValueOnce([activeInstance]);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" pollIntervalMs={100} />);

    expect(await screen.findByText('web-lab-01')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('筛选实例名'), { target: { value: 'no-match' } });
    expect(await screen.findByText('暂无实例')).toBeTruthy();

    await waitFor(() => {
      expect(polls).toHaveLength(1);
    });
    act(() => {
      polls.at(-1)?.();
    });
    await act(async () => {
      failedRefresh.reject(new Error('network unavailable'));
    });

    const table = screen.getByRole('table', { name: '实例列表' });
    const errorNotice = await screen.findByRole('alert');
    const errorRow = errorNotice.closest('tr');

    expect(table.querySelector('tbody tr')?.textContent).toContain('实例管理数据加载失败，请稍后重试。');
    expect(errorRow?.querySelector('td')?.getAttribute('colspan')).toBe(String(table.querySelectorAll('thead th').length));
    expect(screen.queryByText('暂无实例')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    await waitFor(() => {
      expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(3);
    });
  });

  it('keeps VM batch and container rows structurally aligned across active and history views with sub-minute duration', async () => {
    workspaceState.value = {
      workspace: {
        id: 'ws-os-align',
        provider: 'openstack',
        isReadOnly: false,
        capabilities: { provisioning: true, containerSingle: true },
      },
    };
    fetchSingleInstancesMock
      .mockResolvedValueOnce({
        batches: [
          {
            ...historyBatch,
            batch: { ...historyBatch.batch, id: 'active-vm-batch', name: '1111', quantity: 1, createdAt: '2026-12-15T08:00:00.000Z' },
            instances: [{ ...activeInstance, id: 'vm-1111-1', name: '1111-1', status: 'running' }],
          },
        ],
        standaloneInstances: [],
      })
      .mockResolvedValueOnce({
        batches: [historyBatch],
        standaloneInstances: [],
      });
    fetchOpenStackContainerLeasesMock
      .mockResolvedValueOnce({
        items: [
          {
            id: 'lease-active-test',
            cloudWorkspaceId: 'ws-os-align',
            instanceId: 'ctr-test-01',
            leaseKind: 'single_isolated',
            hostKey: 'host-pool-1',
            ownerUserId: 'admin',
            ownerUsername: 'admin',
            status: 'active',
            deploymentDetails: { displayName: 'test', image: '10.37.129.2:5050/lab/alpine-web:v1', cpuLimit: 1, memoryLimitMb: 512, storageQuotaGb: 10 },
            externalAccess: { mode: 'http_proxy', containerPort: 80 },
            createdAt: '2026-12-15T09:00:00.000Z',
          },
        ],
      })
      .mockResolvedValueOnce({
        items: [
          {
            id: 'lease-history-fast',
            cloudWorkspaceId: 'ws-os-align',
            instanceId: 'ctr-fast-01',
            leaseKind: 'single_isolated',
            hostKey: 'host-pool-1',
            ownerUserId: 'admin',
            ownerUsername: 'admin',
            status: 'released',
            deploymentDetails: { displayName: 'Fast Release', image: '10.37.129.2:5050/lab/alpine-web:v1', cpuLimit: 1, memoryLimitMb: 512, storageQuotaGb: 10 },
            externalAccess: { mode: 'http_proxy', containerPort: 80 },
            createdAt: '2026-12-15T12:33:10.000Z',
            releasedAt: '2026-12-15T12:33:25.000Z',
          },
        ],
      });

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('test')).toBeTruthy();
    const activeTable = screen.getByRole('table', { name: '实例列表' });
    const activeHeaders = Array.from(activeTable.querySelectorAll('thead th'), th => th.textContent?.trim());
    expect(activeHeaders.indexOf('创建人')).toBeLessThan(activeHeaders.indexOf('状态'));

    const activeRows = Array.from(activeTable.querySelectorAll<HTMLTableRowElement>('tbody tr'));
    expect(activeRows[0]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 个');
    expect(activeRows[0]?.querySelector('[data-slot="batch-status-badges"] [data-status="running"]')?.textContent).toBe('运行中 · 1');
    expect(activeRows[1]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 台');
    expect(activeRows[1]?.querySelector('[data-slot="batch-status-badges"] [data-status="running"]')?.textContent).toBe('运行中 · 1');

    // Switch to 实例历史 tab
    fireEvent.mouseDown(screen.getByRole('tab', { name: '实例历史' }), { button: 0 });
    expect(await screen.findByText('Fast Release')).toBeTruthy();
    const historyTable = screen.getByRole('table', { name: '实例历史' });
    const historyHeaders = Array.from(historyTable.querySelectorAll('thead th'), th => th.textContent?.trim());
    expect(historyHeaders.indexOf('创建人')).toBeLessThan(historyHeaders.indexOf('状态'));

    const historyRows = Array.from(historyTable.querySelectorAll<HTMLTableRowElement>('tbody tr'));
    expect(historyRows[0]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 个');
    expect(historyRows[0]?.querySelector('td[data-column-id="duration"]')?.textContent).toBe('< 1 分钟');
    expect(historyRows[0]?.querySelector('[data-slot="batch-status-badges"] [data-status="destroyed"]')?.textContent).toBe('已销毁 · 1');
    expect(historyRows[1]?.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 台');
    expect(historyRows[1]?.querySelector('[data-slot="batch-status-badges"] [data-status="destroyed"]')?.textContent).toBe('已销毁 · 1');
  });
});
