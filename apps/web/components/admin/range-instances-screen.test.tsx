import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRangeRecoveryIntent } from '../../lib/range-recovery-intent';
import { AdminScreenCacheProvider } from '../../lib/admin-screen-cache';

const listSessionState = vi.hoisted(() => ({ profile: { id: 'admin', username: 'admin', role: 'admin' as 'admin' | 'user' } }));
const { fetchRangeInstanceDetailMock, fetchRangeInstancesMock, fetchProvisionJobsMock, triggerRangeActionMock, pushMock, replaceMock, routerMock, searchParamsState } = vi.hoisted(() => {
  const pushMock = vi.fn();
  const replaceMock = vi.fn();
  return {
    fetchRangeInstanceDetailMock: vi.fn().mockResolvedValue({ id: 'range-1', status: 'running' }),
    fetchRangeInstancesMock: vi.fn(),
    fetchProvisionJobsMock: vi.fn().mockResolvedValue([]),
    triggerRangeActionMock: vi.fn(),
    pushMock,
    replaceMock,
    routerMock: { push: pushMock, replace: replaceMock },
    searchParamsState: { value: '' },
  };
});

vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
  useSearchParams: () => new URLSearchParams(searchParamsState.value),
}));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ token: 'dev-admin-token', profile: listSessionState.profile, isReady: true, login: vi.fn(), logout: vi.fn() }),
}));
vi.mock('../../lib/admin-api', () => ({
  AdminApiError: class AdminApiError extends Error { status = 500; },
  fetchRangeInstanceDetail: fetchRangeInstanceDetailMock,
  fetchProvisionJobs: fetchProvisionJobsMock,
  fetchRangeInstances: fetchRangeInstancesMock,
  triggerRangeAction: triggerRangeActionMock,
}));

import { RangeInstancesScreen } from './range-instances-screen';

async function rangeActionItem(name: string) {
  const existing = screen.queryByRole('menuitem', { name });
  if (existing) return existing;
  for (const trigger of await screen.findAllByRole('button', { name: '更多操作' })) {
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const item = screen.queryByRole('menuitem', { name });
    if (item) return item;
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  }
  throw new Error('Missing menu action: ' + name);
}

describe('RangeInstancesScreen core invariants', () => {
  const runningRow = { id: 'range-1', name: '未知回收', status: 'running', createdAt: '2026-10-14T00:00:00Z' };

  beforeEach(() => {
    window.sessionStorage.clear();
    listSessionState.profile = { id: 'admin', username: 'admin', role: 'admin' };
    fetchRangeInstanceDetailMock.mockReset().mockResolvedValue({ id: 'range-1', status: 'running' });
    fetchRangeInstancesMock.mockReset().mockResolvedValue([runningRow]);
    fetchProvisionJobsMock.mockReset().mockResolvedValue([]);
    triggerRangeActionMock.mockReset();
    pushMock.mockReset(); replaceMock.mockReset(); searchParamsState.value = '';
  });
  afterEach(cleanup);

  it('persists recovery-intake key on lost destroy and routes reload to detail continuation without rewriting', async () => {
    triggerRangeActionMock.mockRejectedValue(new Error('response lost'));
    const view = render(<RangeInstancesScreen />);
    fireEvent.click(await rangeActionItem('销毁实例'));
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));
    await screen.findByText('回收请求结果尚未确认，请进入实例详情查询原请求。');
    const scope = { apiBaseUrl: 'http://localhost:3001', userId: 'admin', workspaceId: '', rangeId: 'range-1' };
    const original = readRangeRecoveryIntent(scope)!;
    expect(triggerRangeActionMock).toHaveBeenCalledWith(scope.apiBaseUrl, 'dev-admin-token', 'range-1', 'destroy', original.key);
    view.unmount();

    render(<RangeInstancesScreen />);
    fireEvent.click(await rangeActionItem('确认回收状态'));
    expect(pushMock).toHaveBeenCalledWith('/admin/ranges/range-1');
    expect(readRangeRecoveryIntent(scope)).toEqual(original);
    expect(triggerRangeActionMock).toHaveBeenCalledTimes(1);
  });

  it('prevents delayed destroy failure after user switch from discarding recovery intent', async () => {
    let rejectAction!: (error: Error) => void;
    triggerRangeActionMock.mockReturnValue(new Promise((_resolve, reject) => { rejectAction = reject; }));
    const view = render(<RangeInstancesScreen />);
    fireEvent.click(await rangeActionItem('销毁实例'));
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));
    await waitFor(() => expect(triggerRangeActionMock).toHaveBeenCalledTimes(1));
    const scope = { apiBaseUrl: 'http://localhost:3001', userId: 'admin', workspaceId: '', rangeId: 'range-1' };
    const original = readRangeRecoveryIntent(scope)!;

    listSessionState.profile = { id: 'other-user', username: 'other-user', role: 'user' };
    view.rerender(<RangeInstancesScreen />);
    await act(async () => rejectAction(new Error('late failure')));
    expect(readRangeRecoveryIntent(scope)).toEqual(original);
  });

  it('triggers destroy without actor payload, exposes reclaim on destroy_failed, and prefetches detail once', async () => {
    triggerRangeActionMock.mockResolvedValue({ id: 'job-2', rangeInstanceId: 'range-1', jobType: 'destroy', status: 'pending' });
    render(<AdminScreenCacheProvider><RangeInstancesScreen apiBaseUrl="http://localhost:3001" /></AdminScreenCacheProvider>);
    const detailBtn = await screen.findByRole('button', { name: '查看详情' });
    fireEvent.mouseEnter(detailBtn); fireEvent.focus(detailBtn); fireEvent.click(detailBtn);
    await waitFor(() => expect(fetchRangeInstanceDetailMock).toHaveBeenCalledOnce());
    expect(pushMock).toHaveBeenCalledWith('/admin/ranges/range-1');
    cleanup();

    fetchRangeInstancesMock.mockResolvedValue([{ id: 'range-df', name: '销毁失败实例', status: 'destroy_failed', createdAt: '2026-07-07T07:00:00Z' }]);
    render(<RangeInstancesScreen apiBaseUrl="http://localhost:3001" />);
    expect(await screen.findByText('销毁失败实例')).toBeTruthy();
    expect(await rangeActionItem('销毁')).toBeTruthy();
  });
});
