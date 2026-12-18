import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudWorkspaceView } from '@/lib/admin-types';

const {
  entriesMock,
  usersMock,
  pricingGetMock,
  pricingPostMock,
  flavorsMock,
  sessionState,
} = vi.hoisted(() => ({
  entriesMock: vi.fn(),
  usersMock: vi.fn(),
  pricingGetMock: vi.fn(),
  pricingPostMock: vi.fn(),
  flavorsMock: vi.fn(),
  sessionState: { isPlatformManager: true, role: 'admin' as 'admin' | 'user' },
}));

vi.mock('@/components/admin/shared/admin-route-link', () => ({
  AdminRouteLink: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
  useAdminRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/lib/billing-lifecycle-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/billing-lifecycle-api')>('@/lib/billing-lifecycle-api')),
  fetchBillingEntries: entriesMock,
  readCachedBillingEntries: () => null,
}));
vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  fetchAdminUsers: usersMock,
  fetchOpenStackPricing: pricingGetMock,
  createOpenStackPricingVersion: pricingPostMock,
  fetchOpenStackFlavors: flavorsMock,
}));
vi.mock('./admin-page-cache', () => ({ useAdminRouteIsActive: () => true }));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({
    token: 'test-token',
    profile: { id: 'u-1', username: 'admin', role: sessionState.role, isPlatformManager: sessionState.isPlatformManager },
    isAdmin: true,
    isReady: true,
    logout: vi.fn(),
  }),
}));

const osWorkspace: CloudWorkspaceView = {
  id: 'os-ws-1',
  provider: 'openstack',
  accountUid: 'keystone:proj-001',
  displayName: '实验室 OpenStack',
  isReadOnly: false,
  activeCloudAccountContextId: 'ctx-os-1',
  contexts: [
    {
      id: 'ctx-os-1',
      cloudWorkspaceId: 'os-ws-1',
      provider: 'openstack',
      accountUid: 'keystone:proj-001',
      displayName: '实验室 OpenStack',
      regionId: 'RegionOne',
      zoneId: 'nova',
      isActive: true,
      status: 'ready',
      imageImportBucket: '',
      bucketStatus: 'ready',
    },
  ],
  capabilities: { provisioning: true, imageImport: true, billingSync: false },
};

vi.mock('./cloud-workspace-provider', () => ({
  cloudProviderLabel: () => 'OpenStack',
  useCloudWorkspace: () => ({
    workspace: osWorkspace,
    profile: { id: 'u-1', username: 'admin', role: sessionState.role, isPlatformManager: sessionState.isPlatformManager },
    isReady: true,
    isSwitching: false,
  }),
}));

import { BillingScreen } from './billing-screen';

describe('OpenStack internal estimate billing & versioned pricing config', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionState.isPlatformManager = true;
    sessionState.role = 'admin';
    usersMock.mockResolvedValue([{ id: 'u-1', username: 'admin', role: 'admin', status: 'active' }]);
    entriesMock.mockResolvedValue({
      version: 2,
      mode: 'resource',
      billingSource: 'internal_estimate',
      billingSourceLabel: '内部估算',
      pricingStatus: 'unconfigured',
      pricingStatusLabel: '未配置单价',
      startAt: '2026-12-01',
      endAt: '2026-12-14',
      page: 1,
      pageSize: 20,
      total: 1,
      items: [
        {
          id: 'single:os-1',
          kind: 'single',
          name: 'OpenStack Web 靶机',
          ownerUserId: 'u-1',
          ownerUsername: 'admin',
          batch: null,
          createdAt: '2026-12-14T01:00:00Z',
          instanceStatus: 'running',
          plannedExpiresAt: null,
          releaseConfirmedAt: null,
          lifecycleStatus: 'active',
          reconciliationStatus: 'current',
          billingStatus: 'issued',
          amounts: [{ currency: 'CNY', pretaxAmount: 1.5 }],
          resourceCount: 1,
          pendingResourceCount: 0,
          lastQueriedAt: null,
          lastVerifiedAt: null,
          coveredThrough: null,
        },
      ],
      currencyTotals: [],
      filteredAmounts: [{ currency: 'CNY', pretaxAmount: 1.5 }],
      pendingResourceCount: 0,
      queryStatus: { lastRunAt: null, nextRunAt: null, queuedCount: 0, runningCount: 0, errorCount: 0 },
    });
    pricingGetMock.mockResolvedValue({
      billingSource: 'internal_estimate',
      billingSourceLabel: '内部估算',
      pricingStatus: 'unconfigured',
      pricingStatusLabel: '未配置单价',
      currentVersion: null,
      versions: [],
    });
    flavorsMock.mockResolvedValue([
      { id: 'flv-3', name: 'cr.4c8g', vcpus: 4, ram: 8192, disk: 60 },
      { id: 'flv-1', name: 'cr.1c1g', vcpus: 1, ram: 1024, disk: 10 },
      { id: 'flv-2', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 40 },
    ]);
    pricingPostMock.mockResolvedValue({ id: 'pv-1', version: 1 });
  });

  afterEach(cleanup);

  it('shows 内部估算 badge, 未配置单价 prompt, full billing table, and admin pricing dialog', async () => {
    render(<BillingScreen apiBaseUrl="https://api.test" />);
    expect(await screen.findByText('OpenStack Web 靶机')).toBeTruthy();
    expect(screen.getAllByText('内部估算').length).toBeGreaterThan(0);
    expect(screen.getByText(/尚未配置 OpenStack 内部单价/)).toBeTruthy();
    expect(screen.queryByText(/私有云不计费/)).toBeNull();
    expect(screen.getByRole('button', { name: /导出账单/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '单价配置' }));
    const dialog = await screen.findByRole('dialog', { name: 'OpenStack 内部估算单价配置' });
    await waitFor(() => expect(within(dialog).getByLabelText(/m1\.medium/)).toBeTruthy());
    const flavorLabels = Array.from(dialog.querySelectorAll('label[for^="flavor-price-"]')).map((el) =>
      el.textContent?.trim(),
    );
    expect(flavorLabels).toEqual(['cr.1c1g (1C/1G)', 'm1.medium (2C/4G)', 'cr.4c8g (4C/8G)']);

    fireEvent.change(within(dialog).getByLabelText(/m1\.medium/), { target: { value: '0.35' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '发布新价格版本' }));
    await waitFor(() =>
      expect(pricingPostMock).toHaveBeenCalledWith(
        'https://api.test',
        'test-token',
        expect.objectContaining({
          effectiveAt: undefined,
          flavorPricesJson: { 'm1.medium': '0.35' },
          containerPricingMode: 'host_share',
          chargeComputeWhenStopped: true,
        }),
        'os-ws-1',
      ),
    );
  });

  it('unwraps backend envelope from fetchOpenStackFlavors without crashing', async () => {
    const actualApi = await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          provider: 'openstack',
          cloudAccountContextId: 'ctx-os-1',
          regionId: 'RegionOne',
          flavors: [{ id: 'flv-1', name: 'm1.medium', vcpus: 4, ram: 8192, disk: 40 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const flavors = await actualApi.fetchOpenStackFlavors('https://api.test', 'test-token', 'ctx-os-1', 'RegionOne');
    expect(flavors).toEqual([{ id: 'flv-1', name: 'm1.medium', vcpus: 4, ram: 8192, disk: 40 }]);
    fetchSpy.mockRestore();
  });

  it('hides pricing config button for non-admin users', async () => {
    sessionState.isPlatformManager = false;
    sessionState.role = 'user';
    render(<BillingScreen apiBaseUrl="https://api.test" />);
    expect(await screen.findByText('OpenStack Web 靶机')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '单价配置' })).toBeNull();
    expect(screen.queryByRole('button', { name: '去配置单价' })).toBeNull();
  });
});
