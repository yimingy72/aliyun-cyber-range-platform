import React from 'react';
import { formatAdminDateTime } from '@/lib/admin-screen';
import { ADMIN_TABLE_WIDTHS } from './shared/admin-data-table';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  fetchSingleInstancesMock,
  fetchProvisionJobsMock,
  fetchPlatformImagesMock,
  fetchInstanceTypeAvailabilityMock,
  launchSingleInstancesMock,
  destroySingleInstanceBatchMock,
  triggerSingleInstanceActionMock,
} = vi.hoisted(() => ({
  fetchSingleInstancesMock: vi.fn(),
  fetchProvisionJobsMock: vi.fn(),
  fetchPlatformImagesMock: vi.fn(),
  fetchInstanceTypeAvailabilityMock: vi.fn(),
  launchSingleInstancesMock: vi.fn(),
  destroySingleInstanceBatchMock: vi.fn(),
  triggerSingleInstanceActionMock: vi.fn(),
}));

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
  launchSingleInstances: launchSingleInstancesMock,
  destroySingleInstanceBatch: destroySingleInstanceBatchMock,
  triggerSingleInstanceAction: triggerSingleInstanceActionMock,
}));

import { SingleInstancesScreen } from './single-instances-screen';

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
    launchSingleInstancesMock.mockReset();
    destroySingleInstanceBatchMock.mockReset();
    triggerSingleInstanceActionMock.mockReset();
    replaceMock.mockReset();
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
    expect(screen.getByText('结束时间')).toBeTruthy();
    expect(screen.getByRole('status', { name: '正在加载实例历史' })).toBeTruthy();
    expect(fetchSingleInstancesMock).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', { view: 'history' });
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

    expect(batchCells).toHaveLength(headers.length);
    expect(cellFor('数量 / 规格')).toBe('1 台');
    expect(cellFor('公网 IP')).toBe('47.1.2.3');
    expect(cellFor('状态')).toBe('1 已销毁');
    expect(cellFor('开启时间')).toBe(formatAdminDateTime(historyBatch.batch.createdAt));
    expect(cellFor('结束时间')).toBe(formatAdminDateTime(historyBatch.batch.expiresAt));
    expect(cellFor('运行时长')).toContain('3 小时');
    expect(cellFor('创建人')).toBe('admin');
  });

  it('renders an active-list error inside the table body and retries in place', async () => {
    fetchSingleInstancesMock
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce([activeInstance]);

    render(<SingleInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('实例管理数据加载失败，请稍后重试。')).toBeTruthy();
    const table = screen.getByRole('table', { name: '实例列表' });

    expect(table).toBeTruthy();
    expect(table.querySelector<HTMLTableColElement>('col[data-dense-column="actions"]')?.style.width).toBe(ADMIN_TABLE_WIDTHS.rangeActions);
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
        { view: 'history' },
      );
    });

    await act(async () => {
      pendingHistory.resolve([]);
    });
  });

  it('silently polls changing instances without replaying unchanged rows or overlapping requests', async () => {
    const pendingRefresh = createDeferred<unknown>();
    const polls: Array<() => void> = [];
    vi.spyOn(window, 'setInterval').mockImplementation((callback, delay) => {
      if (delay === 100) {
        polls.push(callback as () => void);
      }
      return 1;
    });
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
    const callbacks: Array<() => void> = [];
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const interval = vi.spyOn(window, 'setInterval').mockImplementation((callback, delay) => {
      if (delay === 100 || delay === 60_000) callbacks.push(callback as () => void);
      return callbacks.length;
    });
    const clearInterval = vi.spyOn(window, 'clearInterval');
    fetchSingleInstancesMock.mockResolvedValueOnce([{ ...activeInstance, status: 'creating' }]).mockResolvedValue([activeInstance]);
    const view = render(<SingleInstancesScreen pollIntervalMs={100} />);
    await screen.findByText('web-lab-01');
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 100);
    await act(async () => { callbacks.at(-1)?.(); });
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
    expect(await within(screen.getByRole('table', { name: '实例列表' })).findByText('运行中')).toBeTruthy();

    hidden = true;
    fireEvent(document, new Event('visibilitychange'));
    expect(clearInterval).toHaveBeenLastCalledWith(2);
    act(() => { callbacks.at(-1)?.(); });
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(2);
    hidden = false;
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(3);
    expect(interval).toHaveBeenLastCalledWith(expect.any(Function), 60_000);

    routeState.active = false;
    view.rerender(<SingleInstancesScreen pollIntervalMs={100} />);
    expect(clearInterval).toHaveBeenLastCalledWith(3);
    fireEvent.focus(window);
    expect(fetchSingleInstancesMock).toHaveBeenCalledTimes(3);
  });

  it('adds an in-table retryable error row ahead of retained rows when revalidation fails', async () => {
    const failedRefresh = createDeferred<unknown>();
    const polls: Array<() => void> = [];
    vi.spyOn(window, 'setInterval').mockImplementation((callback, delay) => {
      if (delay === 100) {
        polls.push(callback as () => void);
      }
      return 1;
    });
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
    const polls: Array<() => void> = [];
    vi.spyOn(window, 'setInterval').mockImplementation((callback, delay) => {
      if (delay === 100) {
        polls.push(callback as () => void);
      }
      return 1;
    });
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
});
