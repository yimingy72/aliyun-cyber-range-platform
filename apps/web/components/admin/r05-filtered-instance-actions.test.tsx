import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstancePowerPreview, RangeInstance } from '@/lib/admin-types';

const mocks = vi.hoisted(() => ({ singles: vi.fn(), ranges: vi.fn(), router: { push: vi.fn(), replace: vi.fn() },
  session: { token: 'fixture-token', profile: { id: 'creator', username: 'creator', role: 'admin' }, isAdmin: true, isReady: true, logout: vi.fn() },
  workspace: { id: 'scope-a', provider: 'alibaba_cloud', isReadOnly: false, capabilities: { provisioning: true, rangeProvisioning: true } },
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ workspace: mocks.workspace }), cloudProviderLabel: () => '阿里云' }));
vi.mock('./range-instance-create-button', () => ({ RangeInstanceCreateButton: () => null }));
vi.mock('@/lib/admin-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/admin-api')>(),
  fetchSingleInstances: mocks.singles, fetchRangeInstances: mocks.ranges,
  fetchProvisionJobs: async () => [], fetchPackedImageTasks: async () => [],
}));
import { SingleInstancesScreen } from './single-instances-screen';
import { RangeInstancesScreen } from './range-instances-screen';

type Mode = 'single' | 'range';
type RecordedRequest = { path: string; method: string; body: unknown };

function filteredMember(mode: Mode): RangeInstance & { name: string } {
  return { id: `${mode}-matched`, name: '筛选匹配成员', instanceMode: mode, status: 'running',
    createdAt: '2026-11-15T01:00:00Z', expiresAt: '2030-12-31T00:00:00Z', ownerUserId: 'creator',
    // The single response retains its original association, while partial range metadata is removed by the API.
    singleInstanceBatchId: mode === 'single' ? 'mixed-batch' : undefined, launchBatch: null,
    singleInstanceConfig: mode === 'single' ? { baseName: '匹配成员', quantityIndex: 1, hostKey: 'host', hostName: null, platformImageAssetId: 'fixture-asset', imageId: 'fixture-image', imageDisplayName: 'Fixture', cpu: 2, memory: 2, systemDiskSize: 40 } : undefined,
  };
}

function renderFiltered(mode: Mode, filter = 'creator=me') {
  const member = filteredMember(mode);
  if (filter === 'source=class') member.source = 'class';
  const requests: RecordedRequest[] = [];
  const powerPath = `/admin/instance-power/${mode}/${member.id}`;
  const destroyPath = `/admin/${mode === 'single' ? 'instances' : 'ranges'}/${member.id}/destroy`;
  const preview: InstancePowerPreview = { target: { kind: mode, id: member.id }, action: 'economical_stop', scheduledAt: null,
    planDigest: 'a'.repeat(64), plans: [{ instanceId: member.id, instanceName: member.name, expiresAt: member.expiresAt ?? null,
      hosts: [{ nodeId: 'host', name: '匹配云主机', instanceId: 'i-matched', originalStatus: 'Running', originalStoppedMode: null }] }],
    skipped: [], warnings: [], replacingSchedule: false };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    const method = init?.method ?? 'GET';
    requests.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    let body: unknown;
    if (path === powerPath && method === 'GET') body = { instances: [{ id: member.id, name: member.name, status: 'running', powerControl: null }], jobs: [], warnings: [] };
    else if (path === `${powerPath}/preview` && method === 'GET') body = preview;
    else if (path === powerPath && method === 'POST') body = { status: 'accepted' };
    else if (path === destroyPath && method === 'POST') body = { id: 'job-matched', rangeInstanceId: member.id, status: 'pending' };
    else throw new Error(`Unexpected filtered action endpoint ${method} ${path}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  mocks.singles.mockResolvedValue({ batches: [], standaloneInstances: [member] });
  mocks.ranges.mockResolvedValue([member]);
  window.history.replaceState(null, '', `/admin/${mode === 'single' ? 'instances' : 'ranges'}?${filter}`);
  render(mode === 'single' ? <SingleInstancesScreen /> : <RangeInstancesScreen />);
  return { member, requests, powerPath, destroyPath };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

describe('creator-filtered partial batch action requests', () => {
  it.each(['single', 'range'] as const)('only offers individual operations for a partial classroom %s batch', async mode => {
    const { member, requests } = renderFiltered(mode, 'source=class');
    const row = (await screen.findByText(member.name)).closest('tr')!;
    expect(screen.queryByRole('button', { name: '更多批次操作' })).toBeNull();
    fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: '销毁实例', exact: true })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /销毁整批|打包镜像/ })).toBeNull();
    expect(requests.every(request => !request.path.includes('batch') && request.method === 'GET')).toBe(true);
  });

  it.each(['single', 'range'] as const)('submits %s power control only for the matched individual target', async mode => {
    const { member, requests, powerPath } = renderFiltered(mode);
    const row = (await screen.findByText(member.name)).closest('tr')!;
    expect(screen.queryByRole('button', { name: '更多批次操作' })).toBeNull();
    fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '节省停机', exact: true }));
    const dialog = await screen.findByRole('dialog', { name: `立即节省停机 · ${member.name}` });
    fireEvent.click(within(dialog).getByRole('button', { name: '核对目标与影响' }));
    await within(dialog).findByText('将处理 1 个实例 / 1 台 ECS');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '确认启停操作影响' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认节省停机' }));
    await waitFor(() => expect(requests.filter(request => request.method === 'POST')).toEqual([
      { path: powerPath, method: 'POST', body: { action: 'economical_stop', planDigest: 'a'.repeat(64) } },
    ]));
    expect(requests.every(request => !request.path.includes('_batch') && !request.path.includes('excluded'))).toBe(true);
  });

  it.each(['single', 'range'] as const)('submits %s destruction only for the matched individual target', async mode => {
    const { member, requests, destroyPath } = renderFiltered(mode);
    const row = (await screen.findByText(member.name)).closest('tr')!;
    expect(screen.queryByRole('button', { name: '更多批次操作' })).toBeNull();
    fireEvent.keyDown(within(row).getByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '销毁实例', exact: true }));
    expect(requests.filter(request => request.method === 'POST')).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: '确认销毁' }));
    await waitFor(() => expect(requests.filter(request => request.method === 'POST')).toEqual([
      { path: destroyPath, method: 'POST', body: mode === 'single' ? {} : null },
    ]));
    expect(requests.every(request => !request.path.includes('batches') && !request.path.includes('excluded'))).toBe(true);
  });
});
