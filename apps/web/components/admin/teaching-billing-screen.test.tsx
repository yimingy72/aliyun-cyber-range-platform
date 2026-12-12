import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminScreenCacheProvider } from '@/lib/admin-screen-cache';
import type { TeachingBillingSummary } from '@/lib/teaching-billing';
import { AdminRouteIntentContext } from './shared/admin-route-link';
import { TeachingBillingScreen } from './teaching-billing-screen';

const mocks = vi.hoisted(() => ({ request: vi.fn(), allowed: true, source: 'space-a' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search), useRouter: () => ({}) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'fixture-token', isReady: true }) }));
vi.mock('./theory/workspace', async original => ({ ...await original<typeof import('./theory/workspace')>(),
  useTheoryRequest: () => ({ request: mocks.request, canOpen: () => mocks.allowed, source: mocks.source }),
}));

const summary: TeachingBillingSummary = { classId: 'class-a', className: '网络安全一班', learnerId: null, username: null,
  taskCount: 3, environmentCount: 12, lineCount: 18, pendingCount: 2, reviewCount: 1, sharedCount: 1,
  latestLineUpdatedAt: '2026-12-11T06:00:00Z', amounts: [{ currency: 'CNY', amount: '9007199254740993.123456789' }, { currency: 'USD', amount: '-0.000000001' }] };
function listCalls() { return mocks.request.mock.calls.filter(([path]) => !path.includes('/options?')); }
function show(module: 'teaching' | 'range' = 'teaching') {
  return render(<TeachingBillingScreen module={module} />, { wrapper: ({ children }) =>
    <AdminScreenCacheProvider><AdminRouteIntentContext.Provider value={() => false}>{children}</AdminRouteIntentContext.Provider></AdminScreenCacheProvider> });
}
beforeEach(() => {
  mocks.allowed = true; mocks.source = 'space-a'; mocks.request.mockReset(); localStorage.clear();
  window.history.replaceState(null, '', '/admin/teaching/billing');
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false });
  mocks.request.mockImplementation(async (path: string) => {
    const query = new URL(path, 'http://localhost').searchParams;
    if (path.includes('/options?')) return { items: [{ id: 'class-a', name: summary.className }], total: 1, page: 1, pageSize: 20 };
    return { items: [summary], total: 41, page: Number(query.get('page')), pageSize: Number(query.get('pageSize')), view: query.get('view') };
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });

describe('teaching billing filters and drill-down', () => {
  it('keeps the three views in the standard header and preserves exact decimal amounts by currency', async () => {
    show();
    await screen.findByText(summary.className);
    const views = screen.getByRole('navigation', { name: '费用视图' });
    expect(views.closest('[data-slot="admin-page-header"]')).toBeTruthy();
    expect(within(views).getAllByRole('link')).toHaveLength(3);
    expect(screen.getByText('9,007,199,254,740,993.123456789')).toBeTruthy();
    expect(screen.getByText('-0.000000001')).toBeTruthy();
    expect(screen.getByText('CNY')).toBeTruthy();
    expect(screen.getByText('USD')).toBeTruthy();
    expect(screen.getByRole('button', { name: '更多条件' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('retains draft billing month while other conditions change and resets dependent filters on class change', async () => {
    window.history.replaceState(null, '', '/admin/teaching/billing?classId=class-a&learnerId=learner-a&taskId=task-a&mode=range&page=2');
    const view = show();
    await screen.findByRole('link', { name: `${summary.className}的学员费用` });
    const month = screen.getByLabelText('账期') as HTMLInputElement;
    fireEvent.change(month, { target: { value: '2026-11' } });
    fireEvent.click(screen.getByRole('button', { name: '清除环境类型筛选' }));
    view.rerender(<TeachingBillingScreen module="teaching" />);
    expect((screen.getByLabelText('账期') as HTMLInputElement).value).toBe('2026-11');
    fireEvent.click(screen.getByRole('button', { name: '清除班级筛选' }));
    const query = new URLSearchParams(window.location.search);
    expect(query.has('classId')).toBe(false);
    expect(query.has('learnerId')).toBe(false);
    expect(query.has('taskId')).toBe(false);
    expect(query.has('page')).toBe(false);
  });

  it('explains an empty billing month and keeps native month selection, clearing and submission', async () => {
    show();
    await screen.findByText(summary.className);
    const month = screen.getByLabelText('账期') as HTMLInputElement;
    expect(month.type).toBe('month');
    expect(month.min).toBe('0001-01');
    expect(month.max).toBe('9999-12');
    expect(screen.getByText('全部账期')).toBeTruthy();
    fireEvent.change(month, { target: { value: '2026-11' } });
    expect(screen.queryByText('全部账期')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '清空账期' }));
    expect(month.value).toBe('');
    expect(document.activeElement).toBe(month);
    expect(screen.getByText('全部账期')).toBeTruthy();
    fireEvent.change(month, { target: { value: '2026-12' } });
    fireEvent.submit(screen.getByRole('form', { name: '账期筛选' }));
    expect(new URLSearchParams(window.location.search).get('billCycle')).toBe('2026-12');
  });

  it('preserves filters and return destination through class, learner and item drill-down', async () => {
    window.history.replaceState(null, '', '/admin/teaching/billing?status=shared&billCycle=2026-11&page=2');
    show();
    const target = new URL((await screen.findByRole('link', { name: `${summary.className}的学员费用` })).getAttribute('href')!, 'http://localhost');
    expect(Object.fromEntries(target.searchParams)).toMatchObject({ view: 'learners', classId: 'class-a', status: 'shared', billCycle: '2026-11' });
    expect(target.searchParams.has('page')).toBe(false);
    const parent = new URL(target.searchParams.get('returnTo')!, target);
    expect(parent.pathname).toBe('/admin/teaching/billing');
    expect(parent.searchParams.get('page')).toBe('2');
  });

  it('reuses a recent view and explicitly refreshes it on request', async () => {
    const view = show();
    await screen.findByText(summary.className);
    fireEvent.click(within(screen.getByRole('navigation', { name: '费用视图' })).getByRole('link', { name: '学员费用' }));
    view.rerender(<TeachingBillingScreen module="teaching" />);
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    fireEvent.click(within(screen.getByRole('navigation', { name: '费用视图' })).getByRole('link', { name: '班级汇总' }));
    view.rerender(<TeachingBillingScreen module="teaching" />);
    await screen.findByText(summary.className);
    expect(listCalls()).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(listCalls()).toHaveLength(3));
  });

  it('debounces candidate searches and requests one page without preloading other candidates', async () => {
    show();
    await screen.findByText(summary.className);
    expect(mocks.request.mock.calls.some(([path]) => path.includes('/options?'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '班级筛选' }));
    const search = await screen.findByRole('searchbox', { name: '搜索班级' });
    await waitFor(() => expect(mocks.request.mock.calls.filter(([path]) => path.includes('/options?'))).toHaveLength(1));
    vi.useFakeTimers();
    fireEvent.change(search, { target: { value: '网' } });
    fireEvent.change(search, { target: { value: '网络' } });
    fireEvent.change(search, { target: { value: '网络安全' } });
    expect(mocks.request.mock.calls.filter(([path]) => path.includes('/options?'))).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(mocks.request.mock.calls.filter(([path]) => path.includes('/options?'))).toHaveLength(2);
    const query = new URL(mocks.request.mock.lastCall![0], 'http://localhost').searchParams;
    expect(Object.fromEntries(query)).toMatchObject({ kind: 'classes', page: '1', pageSize: '20', search: '网络安全' });
  });

  it('clears the previous workspace and hides rows and candidates when fee permission is revoked', async () => {
    const view = show();
    await screen.findByText(summary.className);
    const count = mocks.request.mock.calls.length;
    mocks.allowed = false; mocks.source = 'revoked';
    view.rerender(<TeachingBillingScreen module="teaching" />);
    expect(screen.queryByText(summary.className)).toBeNull();
    expect(screen.queryByRole('button', { name: '班级筛选' })).toBeNull();
    expect(screen.getByText('当前账号无权查看此范围的费用。')).toBeTruthy();
    await act(async () => {});
    expect(mocks.request).toHaveBeenCalledTimes(count);
  });

  it('corrects an empty out-of-range page and keeps the range module route during reset', async () => {
    window.history.replaceState(null, '', '/admin/billing/classes?view=items&status=pending&page=5');
    mocks.request.mockResolvedValue({ items: [], view: 'items', total: 0, page: 5, pageSize: 20 });
    show('range');
    await screen.findByText('当前条件下没有费用明细。');
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('page')).toBe('1'));
    expect(screen.getByRole('link', { name: '清除筛选' }).getAttribute('href')).toBe('/admin/billing/classes?view=items&pageSize=20');
  });
});
