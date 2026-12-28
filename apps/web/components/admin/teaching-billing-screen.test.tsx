import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminScreenCacheProvider } from '@/lib/admin-screen-cache';
import type { TeachingBillingSummary } from '@/lib/teaching-billing';
import { AdminRouteIntentContext } from './shared/admin-route-link';
import { TeachingBillingScreen } from './teaching-billing-screen';

const mocks = vi.hoisted(() => ({ request: vi.fn(), allowed: true, source: 'space-a' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search), useRouter: () => ({}) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ token: 'fixture-token', isReady: true }) }));
vi.mock('./theory/workspace', async original => ({
  ...await original<typeof import('./theory/workspace')>(),
  useTheoryRequest: () => ({ request: mocks.request, canOpen: () => mocks.allowed, source: mocks.source }),
}));

const summary: TeachingBillingSummary = {
  classId: 'class-a', className: '网络安全一班', learnerId: null, username: null,
  taskCount: 3, environmentCount: 12, lineCount: 18, pendingCount: 2, reviewCount: 1, sharedCount: 1,
  latestLineUpdatedAt: '2026-12-11T06:00:00Z',
  amounts: [{ currency: 'CNY', amount: '9007199254740993.123456789' }, { currency: 'USD', amount: '-0.000000001' }],
};

function show(module: 'teaching' | 'range' = 'teaching') {
  return render(<TeachingBillingScreen module={module} />, {
    wrapper: ({ children }) => (
      <AdminScreenCacheProvider>
        <AdminRouteIntentContext.Provider value={() => false}>{children}</AdminRouteIntentContext.Provider>
      </AdminScreenCacheProvider>
    ),
  });
}

beforeEach(() => {
  mocks.allowed = true; mocks.source = 'space-a'; mocks.request.mockReset(); localStorage.clear();
  window.history.replaceState(null, '', '/admin/teaching/billing');
  mocks.request.mockImplementation(async (path: string) => {
    const query = new URL(path, 'http://localhost').searchParams;
    if (path.includes('/options?')) return { items: [{ id: 'class-a', name: summary.className }], total: 1, page: 1, pageSize: 20 };
    return { items: [summary], total: 41, page: Number(query.get('page')), pageSize: Number(query.get('pageSize')), view: query.get('view') };
  });
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe('TeachingBillingScreen core invariants', () => {
  it('preserves exact BigDecimal amounts separated by currency and resets dependent filters on class clear', async () => {
    window.history.replaceState(null, '', '/admin/teaching/billing?classId=class-a&learnerId=learner-a&taskId=task-a&page=2');
    show();
    await screen.findByRole('link', { name: `${summary.className}的学员费用` });
    expect(screen.getByText('9,007,199,254,740,993.123456789')).toBeTruthy();
    expect(screen.getByText('-0.000000001')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除班级筛选' }));
    const query = new URLSearchParams(window.location.search);
    expect(query.has('classId')).toBe(false);
    expect(query.has('learnerId')).toBe(false);
    expect(query.has('taskId')).toBe(false);
    expect(query.has('page')).toBe(false);
  });

  it('clears rows immediately when fee permission is revoked and clamps out-of-range empty pages', async () => {
    const view = show();
    await screen.findByText(summary.className);
    const count = mocks.request.mock.calls.length;
    mocks.allowed = false; mocks.source = 'revoked';
    view.rerender(<TeachingBillingScreen module="teaching" />);
    expect(screen.queryByText(summary.className)).toBeNull();
    await act(async () => {});
    expect(mocks.request).toHaveBeenCalledTimes(count);
    cleanup();

    mocks.allowed = true; mocks.source = 'space-a';
    window.history.replaceState(null, '', '/admin/billing/classes?view=items&status=pending&page=5');
    mocks.request.mockResolvedValue({ items: [], view: 'items', total: 0, page: 5, pageSize: 20 });
    show('range');
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('page')).toBe('1'));
  });
});
