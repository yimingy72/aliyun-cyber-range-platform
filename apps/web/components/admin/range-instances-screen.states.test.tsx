import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  fetchProvisionJobsMock,
  fetchRangeInstancesMock,
  triggerRangeActionMock,
} = vi.hoisted(() => ({
  fetchProvisionJobsMock: vi.fn(),
  fetchRangeInstancesMock: vi.fn(),
  triggerRangeActionMock: vi.fn(),
}));

const { pushMock, replaceMock, routerMock, searchParamsState } = vi.hoisted(() => {
  const push = vi.fn();
  const replace = vi.fn();

  return {
    pushMock: push,
    replaceMock: replace,
    routerMock: {
      push,
      replace,
    },
    searchParamsState: { value: '' },
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  useSearchParams: () => new URLSearchParams(searchParamsState.value),
}));

vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    token: 'dev-admin-token',
    profile: { id: 'admin', username: 'admin', role: 'admin' },
    isReady: true,
    logout: vi.fn(),
  }),
}));

vi.mock('../../lib/admin-api', () => ({
  AdminApiError: class AdminApiError extends Error {
    constructor(readonly status: number, message?: string) {
      super(message);
    }
  },
  fetchProvisionJobs: fetchProvisionJobsMock,
  fetchRangeInstances: fetchRangeInstancesMock,
  triggerRangeAction: triggerRangeActionMock,
}));

import { RangeInstancesScreen } from './range-instances-screen';

function createPendingPromise<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });

  return {
    promise,
    resolve: resolve!,
  };
}

describe('RangeInstancesScreen list states', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    fetchProvisionJobsMock.mockReset();
    fetchRangeInstancesMock.mockReset();
    triggerRangeActionMock.mockReset();
    pushMock.mockReset();
    replaceMock.mockReset();
    searchParamsState.value = '';
    window.history.replaceState(null, '', '/admin/ranges');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.platformTheme;
  });

  it('retains the active overview on a direct history visit and filters the live list from it', async () => {
    document.documentElement.dataset.platformTheme = 'cel';
    searchParamsState.value = 'view=history';
    window.history.replaceState(null, '', '/admin/ranges?view=history');
    const activeRows = createPendingPromise<Array<{ id: string; name: string; status: string }>>();
    fetchRangeInstancesMock.mockImplementation((_url, _token, { view }) => view === 'history'
      ? Promise.resolve([{ id: 'historical', name: '历史靶场', status: 'destroyed' }])
      : activeRows.promise);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen />);
    const overview = screen.getByRole('group', { name: '按当前实例状态筛选' });
    expect(overview.textContent).toContain('运行中—');
    expect(await screen.findByText('历史靶场')).toBeTruthy();

    activeRows.resolve([
      { id: 'live', name: '运行靶场', status: 'running' },
      { id: 'starting', name: '创建靶场', status: 'creating' },
    ]);
    const running = await screen.findByRole('button', { name: /运行中\s*01/ });
    expect(screen.getByRole('group', { name: '按当前实例状态筛选' })).toBe(overview);
    fireEvent.click(running);
    expect(await screen.findByText('运行靶场')).toBeTruthy();
    expect(screen.queryByText('创建靶场')).toBeNull();
    expect(screen.getByRole('tab', { name: '实例列表' }).getAttribute('aria-selected')).toBe('true');
  });

  it('keeps range columns and a table-body empty state for no active instances', async () => {
    fetchRangeInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByRole('columnheader', { name: '实例 / 批次' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: '实例列表' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('筛选实例名')).toBeTruthy();
    expect(screen.getByText('还没有编排实例').closest('td')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '所属靶场' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '状态' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '公网 IP' })).toBeTruthy();
    const activeHeaders = Array.from(screen.getByRole('table', { name: '编排实例列表' }).querySelectorAll('thead th'), th => th.textContent?.trim());
    expect(activeHeaders).toEqual(['实例 / 批次', '所属靶场', '公网 IP', '创建时间', '创建人', '状态', '操作']);
    const actions = screen.getByRole('table', { name: '编排实例列表' }).querySelector<HTMLTableColElement>('col[data-dense-column="actions"]');
    expect(actions?.style.width).toBe('var(--instance-actions-width, 11rem)');
  });

  it.each(['active', 'history'])('shows the explicit DNAT public IP in the %s list', async view => {
    searchParamsState.value = view === 'history' ? 'view=history' : '';
    fetchRangeInstancesMock.mockResolvedValue([{ id: 'range-ip', name: 'DNAT 靶场', status: view === 'history' ? 'destroyed' : 'running', dnatPublicIp: '39.1.2.3' }]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const cell = (await screen.findByText('39.1.2.3')).closest('td');
    const headers = screen.getAllByRole('columnheader');
    const index = headers.findIndex(header => header.textContent === '公网 IP');
    expect(cell?.parentElement?.children[index]).toBe(cell);
  });

  it('reads the history view from the URL before the first fetch settles', async () => {
    const pendingInstances = createPendingPromise<never[]>();

    searchParamsState.value = 'view=history';
    fetchRangeInstancesMock.mockReturnValue(pendingInstances.promise);
    fetchProvisionJobsMock.mockReturnValue(createPendingPromise<never[]>().promise);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect((await screen.findByRole('tab', { name: '实例历史' })).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('columnheader', { name: '起止时间' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '状态' })).toBeTruthy();
    const historyHeaders = Array.from(screen.getByRole('table', { name: '编排实例历史' }).querySelectorAll('thead th'), th => th.textContent?.trim());
    expect(historyHeaders).toEqual(['实例 / 批次', '所属靶场', '公网 IP', '起止时间', '持续时长', '创建人', '状态', '操作']);
    const actions = screen.getByRole('table', { name: '编排实例历史' }).querySelector<HTMLTableColElement>('col[data-dense-column="actions"]');
    const historyWidth = 'var(--instance-actions-width, 9.25rem)';
    expect(actions?.style.width).toBe(historyWidth);
    const frame = actions?.closest<HTMLElement>('[data-range-directory]');
    expect(frame?.style.getPropertyValue('--admin-table-min-primary')).toContain(historyWidth);
    expect(frame?.closest('[data-list-mode="history"]')).toBeTruthy();
    expect(fetchRangeInstancesMock).toHaveBeenCalledWith(
      'http://localhost:3001',
      'dev-admin-token',
      { view: 'history', historyJobs: true },
    );
  });

  it('keeps the history list toolbar and marks its detail action as an outline button', async () => {
    searchParamsState.value = 'view=history';
    fetchRangeInstancesMock.mockResolvedValue([
      {
        id: 'range-history',
        name: '已回收靶场',
        templateNameSnapshot: '企业攻防靶场',
        status: 'destroyed',
        createdAt: '2026-07-22T08:00:00.000Z',
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect((await screen.findByRole('tab', { name: '实例历史' })).getAttribute('aria-selected')).toBe('true');
    const detailAction = screen.getByRole('button', { name: '查看详情' });
    expect(detailAction.getAttribute('data-variant')).toBe('outline');
    expect(detailAction.closest('[data-slot="range-history-detail-action"]')).toBeTruthy();
  });

  it.each([
    [345, ['name', 'status', 'actions'], true],
    [767, ['name', 'dnatPublicIp', 'timeRange', 'status', 'actions'], true],
    [992, ['name', 'template', 'dnatPublicIp', 'timeRange', 'status', 'actions'], false],
    [1159, ['name', 'template', 'dnatPublicIp', 'timeRange', 'duration', 'createdBy', 'status', 'actions'], false],
  ] as const)('restores range history fields at a container width of %i without redundant toggles', async (width, visible, expectsToggle) => {
    document.documentElement.dataset.platformTheme = 'cel';
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
    searchParamsState.value = 'view=history';
    fetchRangeInstancesMock.mockResolvedValue([{
      id: 'history', name: '历史实例', status: 'destroyed', createdBy: '演示用户',
      dnatPublicIp: '192.0.2.1', createdAt: '2026-07-22T08:00:00.000Z',
    }]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);
    const row = (await screen.findByText('历史实例')).closest('tr')!;
    expect(Array.from(row.cells, cell => cell.dataset.columnId)).toEqual(visible);
    expect(row.querySelector('td[data-column-id="status"]')?.textContent).toContain('已销毁');
    expect(screen.getByRole('button', { name: '查看详情' }).closest('tr')).toBe(row);
    if (expectsToggle) {
      const toggle = screen.getByRole('button', { name: '展开字段 历史实例' });
      expect(toggle.textContent).not.toContain('更多信息');
      fireEvent.click(toggle);
      const detailsRow = screen.getByText('演示用户').closest('tr')!;
      expect(detailsRow.querySelector('td')?.colSpan).toBe(visible.length);
      expect(detailsRow.textContent).not.toContain('实例 / 批次');
    } else {
      expect(screen.queryByRole('button', { name: '展开字段 历史实例' })).toBeNull();
      expect(screen.getByText('演示用户')).toBeTruthy();
    }
    expect(screen.getAllByText('192.0.2.1')).toHaveLength(1);
  });

  it('never renders a nested details toggle on expanded batch member rows at narrow widths', async () => {
    document.documentElement.dataset.platformTheme = 'cel';
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(345);
    searchParamsState.value = 'view=history';
    fetchRangeInstancesMock.mockResolvedValue([
      {
        id: 'batch-1',
        name: '演练批次-1',
        status: 'destroyed',
        templateNameSnapshot: '企业攻防靶场',
        dnatPublicIp: '39.105.128.101',
        createdAt: '2026-07-22T08:00:00.000Z',
        launchBatch: { id: 'rb-1', name: '演练批次', index: 1, quantity: 2 },
      },
      {
        id: 'batch-2',
        name: '演练批次-2',
        status: 'destroyed',
        templateNameSnapshot: '企业攻防靶场',
        dnatPublicIp: '39.105.128.102',
        createdAt: '2026-07-22T08:00:00.000Z',
        launchBatch: { id: 'rb-1', name: '演练批次', index: 2, quantity: 2 },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);
    fireEvent.click(await screen.findByRole('button', { name: '展开批次 演练批次' }));
    const memberRow = screen.getByText('演练批次-1').closest('tr')!;
    expect(memberRow.dataset.rowKind).toBe('member');
    expect(memberRow.querySelector('[data-instance-details]')).toBeNull();
    expect(memberRow.querySelector('[data-instance-inline-meta]')?.textContent).toContain('39.105.128.101');
  });

  it.each(['cel', 'data-dense', 'kontur-paper'])('aligns history name and status cells across batch, member, and standalone rows in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    searchParamsState.value = 'view=history';
    fetchRangeInstancesMock.mockResolvedValue([
      {
        id: 'batch-1',
        name: '演练批次-1',
        status: 'destroyed',
        templateNameSnapshot: '企业攻防靶场',
        createdAt: '2026-07-22T08:00:00.000Z',
        launchBatch: { id: 'rb-1', name: '演练批次', index: 1, quantity: 2 },
      },
      {
        id: 'batch-2',
        name: '演练批次-2',
        status: 'create_failed',
        templateNameSnapshot: '企业攻防靶场',
        createdAt: '2026-07-22T08:00:00.000Z',
        launchBatch: { id: 'rb-1', name: '演练批次', index: 2, quantity: 2 },
      },
      {
        id: 'batch-partial-1',
        name: '教学批次-1',
        status: 'destroyed',
        templateNameSnapshot: '企业攻防靶场',
        createdAt: '2026-07-21T10:00:00.000Z',
        launchBatch: { id: 'rb-2', name: '教学批次', index: 1, quantity: 3 },
      },
      {
        id: 'solo-1',
        name: '独立历史靶场',
        status: 'destroyed',
        templateNameSnapshot: '企业攻防靶场',
        createdAt: '2026-07-21T08:00:00.000Z',
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const batchTitle = await screen.findByText('演练批次', { selector: 'strong' });
    expect(batchTitle.getAttribute('data-slot')).toBe('admin-data-table-text');
    const batchRow = batchTitle.closest('tr')!;
    expect(batchRow.dataset.rowKind).toBe('batch');
    const batchNameCell = batchRow.querySelector<HTMLTableCellElement>('td[data-column-id="name"]')!;
    const batchStatusCell = batchRow.querySelector<HTMLTableCellElement>('td[data-column-id="status"]')!;
    expect(batchNameCell.children).toHaveLength(1);
    expect(batchNameCell.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('2 套');
    expect(Array.from(batchStatusCell.querySelectorAll('[data-slot="badge"]'), node => node.textContent)).toEqual(['已销毁 · 1', '创建失败 · 1']);

    const partialBatchRow = screen.getByText('教学批次', { selector: 'strong' }).closest('tr')!;
    const partialMetaCell = partialBatchRow.querySelector<HTMLTableCellElement>('td[data-column-id="name"]')!;
    expect(partialMetaCell.children).toHaveLength(1);
    expect(partialMetaCell.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1/3 套');
    expect(partialBatchRow.querySelector('td[data-column-id="status"] [data-slot="badge"]')?.textContent).toBe('已销毁 · 1');

    fireEvent.click(screen.getByRole('button', { name: '展开批次 演练批次' }));
    const memberRow = screen.getByText('演练批次-1').closest('tr')!;
    expect(memberRow.dataset.rowKind).toBe('member');
    expect(memberRow.querySelector('td[data-column-id="status"] [data-slot="badge"]')?.textContent).toBe('已销毁');

    const soloRow = screen.getByText('独立历史靶场').closest('tr')!;
    expect(soloRow.dataset.rowKind).toBe('single');
    const soloNameCell = soloRow.querySelector<HTMLTableCellElement>('td[data-column-id="name"]')!;
    const soloTitle = soloNameCell.querySelector<HTMLButtonElement>('button[data-detail-opener]')!;
    expect(soloTitle).toBeTruthy();
    expect(soloTitle.getAttribute('data-slot')).toBe('admin-data-table-text');
    expect(soloNameCell.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 套');
    const soloExpandButton = screen.getByRole('button', { name: '展开实例 独立历史靶场' });
    expect(soloExpandButton.getAttribute('aria-expanded')).toBe('false');
    expect(soloNameCell.querySelector('[aria-hidden="true"]')).toBeTruthy();
    expect(soloRow.querySelector('td[data-column-id="status"] [data-slot="badge"]')?.textContent).toBe('已销毁');

    fireEvent.click(soloExpandButton);
    expect(screen.getByRole('button', { name: '收起实例 独立历史靶场' }).getAttribute('aria-expanded')).toBe('true');
    const soloMemberRow = soloRow.nextElementSibling as HTMLTableRowElement | null;
    expect(soloMemberRow?.dataset.rowKind).toBe('member');
    expect(soloMemberRow?.querySelector('[data-instance-details]')).toBeNull();
    expect(soloMemberRow?.querySelector('button[data-detail-opener]')?.id).toBe('range-name-solo-1-member');
    fireEvent.click(screen.getByRole('button', { name: '收起实例 独立历史靶场' }));
    expect(soloRow.nextElementSibling).toBeNull();
  });

  it('unifies active list first column across single and batch rows and expands single rows into direct member rows', async () => {
    document.documentElement.dataset.platformTheme = 'kontur-paper';
    fetchRangeInstancesMock.mockResolvedValue([
      {
        id: 'solo-active-1',
        name: '北京联通培训',
        status: 'running',
        templateNameSnapshot: '企业攻防靶场',
        dnatPublicIp: '39.105.128.10',
        createdBy: 'admin',
        createdAt: '2026-07-22T08:00:00.000Z',
      },
      {
        id: 'batch-active-1',
        name: '兴业培训-1',
        status: 'running',
        templateNameSnapshot: '企业攻防靶场',
        dnatPublicIp: '39.105.128.11',
        createdBy: 'admin',
        createdAt: '2026-07-22T08:00:00.000Z',
        launchBatch: { id: 'rb-active', name: '兴业培训', index: 1, quantity: 9 },
      },
      {
        id: 'batch-active-2',
        name: '兴业培训-2',
        status: 'running',
        templateNameSnapshot: '企业攻防靶场',
        dnatPublicIp: '39.105.128.12',
        createdBy: 'admin',
        createdAt: '2026-07-22T08:00:00.000Z',
        launchBatch: { id: 'rb-active', name: '兴业培训', index: 2, quantity: 9 },
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    const singleTitle = await screen.findByRole('button', { name: '北京联通培训' });
    const singleRow = singleTitle.closest('tr')!;
    expect(singleRow.dataset.rowKind).toBe('single');
    expect(singleTitle.getAttribute('data-slot')).toBe('admin-data-table-text');
    expect(singleTitle.className).toContain('admin-list-link');
    expect(singleRow.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('1 套');

    const batchTitle = screen.getByText('兴业培训', { selector: 'strong' });
    const batchRow = batchTitle.closest('tr')!;
    expect(batchRow.dataset.rowKind).toBe('batch');
    expect(batchRow.querySelector('[data-slot="batch-count-tag"]')?.textContent).toBe('2/9 套');

    fireEvent.click(singleTitle);
    expect(pushMock).toHaveBeenCalledWith('/admin/ranges/solo-active-1');

    fireEvent.click(screen.getByRole('button', { name: '展开实例 北京联通培训' }));
    const expandedMember = singleRow.nextElementSibling as HTMLTableRowElement | null;
    expect(expandedMember?.dataset.rowKind).toBe('member');
    expect(expandedMember?.querySelector('[data-instance-details]')).toBeNull();
    expect(expandedMember?.querySelector('td[data-column-id="dnatPublicIp"]')?.textContent).toBe('39.105.128.10');
    expect(expandedMember?.querySelector('[data-slot="range-instance-actions"]')).toBeTruthy();
  });

  it('writes the selected list view to the URL', async () => {
    fetchRangeInstancesMock.mockResolvedValue([]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    searchParamsState.value = 'source=overview';
    window.history.replaceState(null, '', '/admin/ranges?source=overview');

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('还没有编排实例');
    const activeTab = screen.getByRole('tab', { name: '实例列表' });
    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: 'ArrowRight' });

    await waitFor(() => {
      expect(window.location.pathname).toBe('/admin/ranges');
      expect(window.location.search).toBe('?source=overview&view=history');
    });

    const historyTab = screen.getByRole('tab', { name: '实例历史' });
    historyTab.focus();
    fireEvent.keyDown(historyTab, { key: 'ArrowLeft' });

    await waitFor(() => {
      expect(window.location.search).toBe('?source=overview');
    });
  });

  it('keeps list headers and toolbar visible when the first load fails', async () => {
    fetchRangeInstancesMock.mockRejectedValue(new Error('network unavailable'));
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('无法加载编排实例')).toBeTruthy();
    expect(screen.getByText('靶场实例加载失败，请刷新页面后重试。').closest('td')).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: '实例 / 批次' })).toBeTruthy();
    expect(screen.getByLabelText('筛选实例名')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试加载' })).toBeTruthy();
  });

  it('shows an in-table skeleton immediately when retrying a failed initial load', async () => {
    const pendingRetry = createPendingPromise<never[]>();

    fetchRangeInstancesMock
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockReturnValueOnce(pendingRetry.promise);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('无法加载编排实例');
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));

    expect(screen.getByRole('status', { name: '正在加载编排实例' })).toBeTruthy();
    expect(screen.queryByText('还没有编排实例')).toBeNull();
  });

  it('keeps active rows visible and marks the table busy while active data revalidates', async () => {
    const pendingActiveReload = createPendingPromise<never[]>();

    fetchRangeInstancesMock
      .mockResolvedValueOnce([
        {
          id: 'range-active',
          name: '蓝队靶场',
          templateNameSnapshot: '企业攻防靶场',
          status: 'running',
          createdAt: '2026-07-22T08:00:00.000Z',
        },
      ])
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(pendingActiveReload.promise);
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('蓝队靶场')).toBeTruthy();

    const activeTab = screen.getByRole('tab', { name: '实例列表' });
    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: 'ArrowRight' });
    await screen.findByText('还没有历史实例');
    const historyTab = screen.getByRole('tab', { name: '实例历史' });
    historyTab.focus();
    fireEvent.keyDown(historyTab, { key: 'ArrowLeft' });

    await waitFor(() => {
      expect(screen.getByText('蓝队靶场')).toBeTruthy();
      expect(screen.getByRole('table', { name: '编排实例列表' }).getAttribute('aria-busy')).toBe('true');
    });
  });

  it('keeps rows and reports revalidation failures inside the table body', async () => {
    fetchRangeInstancesMock
      .mockResolvedValueOnce([
        {
          id: 'range-active',
          name: '蓝队靶场',
          templateNameSnapshot: '企业攻防靶场',
          status: 'running',
          createdAt: '2026-07-22T08:00:00.000Z',
        },
      ])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('network unavailable'));
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    expect(await screen.findByText('蓝队靶场')).toBeTruthy();

    const activeTab = screen.getByRole('tab', { name: '实例列表' });
    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: 'ArrowRight' });
    await screen.findByText('还没有历史实例');

    const historyTab = screen.getByRole('tab', { name: '实例历史' });
    historyTab.focus();
    fireEvent.keyDown(historyTab, { key: 'ArrowLeft' });

    const retainedError = await screen.findByRole('alert');
    expect(retainedError.textContent).toContain('正在显示上次成功加载的数据。');
    expect(retainedError.closest('tr')).toBeTruthy();
    expect(retainedError.closest('td')?.getAttribute('colspan')).toBe('7');
    expect(screen.getByText('蓝队靶场')).toBeTruthy();
  });

  it.each(['cel', 'data-dense'])('keeps the in-table retry affordance when search hides a retained snapshot in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    let activeRequests = 0;
    fetchRangeInstancesMock.mockImplementation((_url, _token, options) => {
      if (options?.view === 'history') return Promise.resolve([]);
      activeRequests += 1;
      // The history overview refreshes current instances before returning to the live list.
      if (activeRequests > 2) return Promise.reject(new Error('network unavailable'));
      return Promise.resolve([
        {
          id: 'range-active',
          name: '蓝队靶场',
          templateNameSnapshot: '企业攻防靶场',
          status: 'running',
          createdAt: '2026-07-22T08:00:00.000Z',
        },
      ]);
    });
    fetchProvisionJobsMock.mockResolvedValue([]);

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    await screen.findByText('蓝队靶场');
    fireEvent.change(screen.getByLabelText('筛选实例名'), { target: { value: '未匹配' } });
    await screen.findByText('没有符合条件的实例');

    const activeTab = screen.getByRole('tab', { name: '实例列表' });
    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: 'ArrowRight' });
    await screen.findByRole('tab', { name: '实例历史', selected: true });
    await screen.findByText('没有符合条件的实例');

    const historyTab = screen.getByRole('tab', { name: '实例历史' });
    historyTab.focus();
    fireEvent.keyDown(historyTab, { key: 'ArrowLeft' });

    const retainedError = await screen.findByRole('alert');
    expect(retainedError.closest('tr')).toBeTruthy();
    expect(retainedError.closest('td')?.getAttribute('colspan')).toBe('7');
    expect(screen.getByRole('button', { name: '重试加载' })).toBeTruthy();
    expect(screen.queryByText('还没有编排实例')).toBeNull();
    expect(screen.queryByText('没有符合条件的实例')).toBeNull();
  });

  it('preserves detail navigation and range lifecycle actions', async () => {
    fetchRangeInstancesMock.mockResolvedValue([
      {
        id: 'range-running',
        name: '待关闭靶场',
        templateNameSnapshot: '企业攻防靶场',
        status: 'running',
        createdAt: '2026-07-22T08:00:00.000Z',
      },
    ]);
    fetchProvisionJobsMock.mockResolvedValue([]);
    triggerRangeActionMock.mockResolvedValue({
      id: 'job-destroy',
      rangeInstanceId: 'range-running',
      jobType: 'destroy',
      status: 'pending',
    });

    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);

    fireEvent.click(await screen.findByRole('button', { name: '查看详情' }));
    expect(pushMock).toHaveBeenCalledWith('/admin/ranges/range-running');

    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '销毁实例' }));
    expect(triggerRangeActionMock).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));
    await waitFor(() => {
      expect(triggerRangeActionMock).toHaveBeenCalledWith(
        'http://localhost:3001',
        'dev-admin-token',
        'range-running',
        'destroy',
        expect.any(String),
      );
    });
  });
});
