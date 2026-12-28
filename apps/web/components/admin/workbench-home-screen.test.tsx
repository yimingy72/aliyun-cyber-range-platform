import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminProfile } from '@/lib/admin-types';
import type { WorkbenchHome, WorkbenchInstance } from '@/lib/workbench-api';

Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });

const mocks = vi.hoisted(() => ({
  profile: null as AdminProfile | null, workspaceId: 'space-a', ready: true,
  fetch: vi.fn(), schedule: vi.fn(), fetchInstances: vi.fn(), fetchPersonal: vi.fn(),
  fetchTemplates: vi.fn(), fetchImages: vi.fn(), router: { replace: vi.fn() },
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('./use-admin-session', () => ({ useAdminSession: () => ({ profile: mocks.profile, token: 'token', isReady: true }) }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ profile: mocks.profile, workspace: { id: mocks.workspaceId }, isReady: mocks.ready, isSwitching: false }) }));
vi.mock('./platform-theme-menu', () => ({ usePlatformTheme: () => 'cel' }));
vi.mock('@/lib/workbench-api', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/workbench-api')>()),
  fetchWorkbenchHome: mocks.fetch, fetchWorkbenchSchedule: mocks.schedule,
  fetchWorkbenchInstances: mocks.fetchInstances, fetchPersonalWorkbenchInstances: mocks.fetchPersonal,
  fetchWorkbenchTemplates: mocks.fetchTemplates, fetchWorkbenchImages: mocks.fetchImages,
}));
import { WorkbenchHomeScreen } from './workbench-home-screen';

const row: WorkbenchInstance = { id: 'single-a', name: '本人靶机', instanceMode: 'single', status: 'running', powerState: 'running', powerPhase: null, createdAt: '2026-11-15T01:00:00Z', expiresAt: '2026-11-16T01:00:00Z' };
const managedRow = { ...row, name: '空间运行实例', createdBy: '资源管理员', cloudProvider: 'alibaba_cloud', source: 'private' as const };
function home(overrides: Partial<WorkbenchHome> = {}): WorkbenchHome {
  return {
    instanceView: 'running',
    capabilities: { personalInstances: true, personalTemplates: true, personalImages: true, teachingClasses: false, managementExceptions: false, materialsFirst: false },
    instances: { items: [row], total: 1 },
    templates: { items: [{ id: 'template-a', name: '本人拓扑', createdAt: row.createdAt, status: 'private', visibility: 'private' }], total: 1 },
    images: { items: [{ id: 'image-a', name: '本人镜像', createdAt: row.createdAt, visibility: 'private', enabled: true }], total: 1 },
    classes: null, exceptions: null, ...overrides,
  };
}
function profile(permissions: string[], modules: AdminProfile['modules'] = ['workbench', 'range']): AdminProfile {
  return { id: 'actor', username: '操作员', role: 'user', rbacMode: 'enforce', modules, cloudWorkspaceId: 'space-a', permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.workbench.access', 'module.range.access', ...permissions] }] };
}

beforeEach(() => {
  mocks.profile = profile(['range.instance.read', 'range.orchestration.read', 'range.job.read', 'range.template.read', 'range.image.read', 'range.image.private.read']);
  mocks.workspaceId = 'space-a'; mocks.ready = true;
  mocks.fetch.mockReset(); mocks.schedule.mockReset();
  mocks.fetchInstances.mockReset().mockResolvedValue({ items: [managedRow], total: 1, page: 1 });
  mocks.fetchPersonal.mockReset().mockResolvedValue({ items: [row], total: 1 });
  mocks.fetchTemplates.mockReset().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 10 });
  mocks.fetchImages.mockReset().mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 10 });
  window.history.replaceState(null, '', '/admin/workbench');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('WorkbenchHomeScreen scope and permission invariants', () => {
  it('restricts reads to granted resources for an instance-only reader', async () => {
    mocks.profile = profile(['range.instance.read']);
    mocks.fetch.mockResolvedValue(home({ capabilities: { ...home().capabilities, personalTemplates: false, personalImages: false }, templates: null, images: null }));
    render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人靶机' });
    expect(mocks.fetchPersonal).toHaveBeenCalledWith(expect.anything(), 'token', 'space-a', 'running', expect.any(AbortSignal));
    expect(screen.queryByRole('link', { name: '进入编排实例' })).toBeNull();
  });

  it.each(['identity', 'workspace'] as const)('immediately clears old data and rejects stale response on %s change', async change => {
    let finishOld: (data: WorkbenchHome) => void = () => {};
    mocks.fetch.mockImplementationOnce(() => new Promise<WorkbenchHome>(resolve => { finishOld = resolve; })).mockResolvedValue(home());
    if (change === 'workspace') {
      mocks.profile = { ...mocks.profile!, role: 'admin', isPlatformManager: true, permissionGrants: mocks.profile!.permissionGrants!.map(g => ({ ...g, scopeType: 'platform', scopeId: '' })) };
      mocks.fetchInstances.mockResolvedValueOnce({ items: [managedRow], total: 1, page: 1 }).mockResolvedValue({ items: [{ ...managedRow, name: '新空间靶机' }], total: 1, page: 1 });
    } else {
      mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 }).mockResolvedValue({ items: [{ ...row, id: 'new-i', name: '新账号靶机' }], total: 1 });
    }
    const view = render(<WorkbenchHomeScreen />);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    const oldSignal = mocks.fetch.mock.calls[0]![2].signal as AbortSignal;
    if (change === 'workspace') mocks.workspaceId = 'space-b';
    else mocks.profile = { ...mocks.profile!, id: 'new-actor', username: '新账号' };
    view.rerender(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: change === 'workspace' ? '新空间靶机' : '新账号靶机' });
    await act(async () => finishOld(home()));
    expect(oldSignal.aborted).toBe(true);
    expect(screen.queryByRole('link', { name: '本人靶机' })).toBeNull();
  });

  it('clears revoked sections immediately when permission grants shrink', async () => {
    mocks.fetch.mockResolvedValueOnce(home()).mockResolvedValueOnce(home({ capabilities: { ...home().capabilities, personalImages: false }, images: null, instances: { items: [], total: 0 } }));
    mocks.fetchPersonal.mockResolvedValueOnce({ items: [row], total: 1 }).mockResolvedValue({ items: [], total: 0 });
    const view = render(<WorkbenchHomeScreen />);
    await screen.findByRole('link', { name: '本人镜像' });
    mocks.profile = profile(['range.instance.read', 'range.job.read']);
    view.rerender(<WorkbenchHomeScreen />);
    expect(screen.queryByRole('link', { name: '本人镜像' })).toBeNull();
    expect(screen.queryByRole('table', { name: '最近创建的镜像' })).toBeNull();
  });
});
