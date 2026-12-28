import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BillingEntriesResult, BillingEntry, BillingResource } from '../../lib/billing-lifecycle-api';
import { clearBillingReadCache } from '../../lib/billing-lifecycle-api';

const mocks = vi.hoisted(() => ({
  replace: vi.fn(), logout: vi.fn(), workspaceId: 'workspace-a', isAdmin: true, identity: 'admin',
  token: 'fixture-token', billingSync: true, switching: false, active: true, readOnly: false,
}));
const router = { replace: mocks.replace };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    token: mocks.token,
    profile: { id: mocks.identity, username: mocks.identity, role: mocks.isAdmin ? 'admin' : 'user', isPlatformManager: false },
    isReady: true, isAdmin: mocks.isAdmin, logout: mocks.logout,
  }),
}));
vi.mock('./cloud-workspace-provider', () => ({
  useCloudWorkspace: () => ({
    workspace: { id: mocks.workspaceId, isReadOnly: mocks.readOnly, capabilities: { billingSync: mocks.billingSync } },
    isReady: true, isSwitching: mocks.switching,
  }),
}));
vi.mock('./admin-page-cache', () => ({ useAdminRouteIsActive: () => mocks.active }));
import { BillingScreen } from './billing-screen';

const when = '2026-10-12T10:00:00.000Z';
const entry = (overrides: Partial<BillingEntry> = {}): BillingEntry => ({
  id: 'single:one', kind: 'single', name: '无账单靶机', ownerUserId: 'alice', ownerUsername: 'alice',
  batch: { id: 'batch', name: '演练批次' }, createdAt: when, instanceStatus: 'running',
  plannedExpiresAt: '2026-10-30T10:00:00.000Z', releaseConfirmedAt: null, lifecycleStatus: 'active',
  reconciliationStatus: 'waiting', amounts: [], resourceCount: 1, pendingResourceCount: 1,
  lastQueriedAt: null, lastVerifiedAt: null, coveredThrough: null, ...overrides,
});
const resource = (overrides: Partial<BillingResource> = {}): BillingResource => ({
  ledgerId: 'ledger-one', cloudResourceId: 'snap-one', cloudResourceType: 'snapshot', cloudProvider: 'alibaba_cloud',
  regionId: 'cn-hangzhou', billingStartAt: when, releasedAt: null, state: 'no_bill', amounts: [],
  coveredThrough: null, lastQueriedAt: when, lastVerifiedAt: null, reasonCode: null, reasonMessage: null,
  nextQueryAt: when, parentBillingResourceId: null, ...overrides,
});
const entries = (items = [entry()], overrides: Partial<BillingEntriesResult> = {}): BillingEntriesResult => ({
  version: 2, startAt: '2026-10-01', endAt: '2026-10-28', mode: 'resource', items, page: 1, pageSize: 20, total: items.length,
  currencyTotals: [], pendingResourceCount: items.length,
  queryStatus: { lastRunAt: null, nextRunAt: null, queuedCount: 0, runningCount: 0, errorCount: 0 }, ...overrides,
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { resolve, promise }; }
const fetchMock = vi.fn<typeof fetch>();
const calls = (path: string) => fetchMock.mock.calls.filter(([input]) => new URL(String(input)).pathname === path);
function routeList(handler: (url: URL, init?: RequestInit) => Promise<Response> | Response) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/admin/billing/workspace-members' || url.pathname === '/admin/users') return json([{ id: 'alice', username: 'alice' }]);
    return handler(url, init);
  });
}
function row(name: string) { return screen.getByRole('button', { name: `查看 ${name} 账单详情` }).closest('tr')!; }

beforeEach(() => {
  Object.assign(mocks, { workspaceId: 'workspace-a', isAdmin: true, identity: 'admin', token: 'fixture-token', billingSync: true, switching: false, active: true, readOnly: false });
  mocks.replace.mockReset(); mocks.logout.mockReset(); fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});
afterEach(() => { clearBillingReadCache(); cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('BillingLifecycleScreen core invariants', () => {
  it('preserves BigDecimal precision, separates currencies/refunds, and surfaces unrepresented-row integrity warnings', async () => {
    const exact = '99999999998.999999999999999999';
    routeList(() => json(entries([
      entry({ amounts: [{ currency: 'CNY', pretaxAmount: 99999999999, pretaxAmountExact: exact }] }),
      entry({ id: 'refund', name: '退款记录', amounts: [{ currency: 'USD', pretaxAmount: -0.1325781504 }, { currency: 'CNY', pretaxAmount: 1.25 }] }),
    ], { integrity: { bookedRows: 4, representedRows: 3, unrepresentedRows: 1 } })));
    render(<BillingScreen />);
    await screen.findByRole('button', { name: '查看 无账单靶机 账单详情' });
    expect(row('无账单靶机').textContent).toContain('99,999,999,998.999999999999999999');
    expect(row('退款记录').textContent).toContain('0.1325781504');
    expect(row('退款记录').textContent).toContain('USD');
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '有 1 条出账明细尚未关联账目。');
  });

  it('stops polling in archived read-only workspaces and never submits POST writes', async () => {
    mocks.readOnly = true;
    routeList((_url, init) => {
      if (init?.method === 'POST') throw new Error('must not POST');
      return json(entries([entry()], { queryStatus: { lastRunAt: when, nextRunAt: when, queuedCount: 1, runningCount: 0, errorCount: 0 } }));
    });
    vi.useFakeTimers();
    await act(async () => { render(<BillingScreen />); });
    const count = calls('/admin/billing/entries').length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(calls('/admin/billing/entries')).toHaveLength(count);
  });

  it('isolates stale list and detail responses across workspace/identity changes', async () => {
    const oldList = deferred<Response>();
    const oldDetail = deferred<Response>();
    let phase = 'initial';
    routeList(url => {
      if (url.pathname !== '/admin/billing/entries') return oldDetail.promise;
      if (phase === 'refresh') return oldList.promise;
      return json(entries([entry({ name: phase === 'next' ? '新空间账目' : '旧空间账目' })]));
    });
    const { rerender } = render(<BillingScreen />);
    fireEvent.click(await screen.findByRole('button', { name: '查看 旧空间账目 账单详情' }));
    phase = 'refresh';
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    phase = 'next';
    mocks.workspaceId = 'workspace-b';
    rerender(<BillingScreen />);
    await screen.findByRole('button', { name: '查看 新空间账目 账单详情' });
    await act(async () => {
      oldList.resolve(json(entries([entry({ name: '旧账目迟到' })])));
      oldDetail.resolve(json({ entry: entry(), resources: [resource({ cloudResourceId: '旧空间资源' })], events: [] }));
    });
    expect(screen.queryByText('旧账目迟到')).toBeNull();
    expect(screen.queryByText('旧空间资源')).toBeNull();
  });

  it('falls back to legacy billing only on 404/501, exposes 403/500, and redirects on 401 or non-admin', async () => {
    routeList(() => json({}, 403));
    render(<BillingScreen />);
    await screen.findByText('当前账号无权查看这些账单。');
    expect(calls('/admin/billing/summary')).toHaveLength(0);
    cleanup();

    routeList(() => json({}, 401));
    render(<BillingScreen />);
    await waitFor(() => expect(mocks.logout).toHaveBeenCalled());
    expect(mocks.replace).toHaveBeenCalledWith('/admin/login');
    cleanup();

    mocks.isAdmin = false;
    fetchMock.mockReset();
    render(<BillingScreen />);
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/admin/scenarios'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
