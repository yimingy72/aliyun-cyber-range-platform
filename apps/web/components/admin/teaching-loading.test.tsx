import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ classes: vi.fn(), learners: vi.fn(), roles: vi.fn(),
  session: { isReady: true, token: 'first', isAdmin: true, profile: { id: 'user' } } }));
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => { window.addEventListener('popstate', listener); return () => window.removeEventListener('popstate', listener); };
  const snapshot = () => `${window.location.pathname}${window.location.search}`;
  return {
    usePathname: () => useSyncExternalStore(subscribe, snapshot).split('?')[0],
    useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, snapshot).split('?')[1] ?? ''),
    useRouter: () => ({ replace: (path: string) => { window.history.replaceState(null, '', path); window.dispatchEvent(new PopStateEvent('popstate')); }, push: vi.fn() }),
  };
});
vi.mock('./use-admin-session', () => ({ useAdminSession: () => mocks.session }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => ({ isReady: true, isSwitching: false,
  profile: { id: 'user', username: 'admin', role: 'admin', isPlatformManager: true },
  workspace: { id: 'a', displayName: '教学空间 A', isReadOnly: false } }), cloudProviderLabel: () => '阿里云' }));
vi.mock('@/lib/teaching-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/teaching-api')>(),
  fetchTeachingClasses: mocks.classes, fetchTeachingCreateTeacherCandidates: async () => [], fetchTeachingClassPage: async (...args: Parameters<typeof import('@/lib/teaching-api').fetchTeachingClassPage>) => { const items = await mocks.classes(...args); return { items, total: items.length, page: args[2]?.page ?? 1, pageSize: args[2]?.pageSize ?? 20 }; }, fetchManagedLearnerPage: async (...args: Parameters<typeof import('@/lib/teaching-api').fetchManagedLearnerPage>) => { const items = await mocks.learners(...args); return { items, total: items.length, page: args[2]?.page ?? 1, pageSize: 25 }; }, fetchAuthorizationRoles: mocks.roles }));
vi.mock('@/lib/platform-accounts-api', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/platform-accounts-api')>(),
  fetchPlatformRoles: mocks.roles, fetchPlatformRolesPage: async (...args: Parameters<typeof import('@/lib/platform-accounts-api').fetchPlatformRolesPage>) => {
    const items = await mocks.roles(...args);
    return { items, total: items.length, page: args[2]?.page ?? 1, pageSize: args[2]?.pageSize ?? 20 };
  }, fetchPermissionCatalog: async () => [] }));
import { TeachingClassesScreen } from './teaching-classes-screen';
import { TeachingLearnersScreen } from './teaching-learners-screen';
import { AuthorizationRolesScreen } from './authorization-roles-screen';

afterEach(() => { window.history.replaceState(null, '', '/'); cleanup(); vi.resetAllMocks(); mocks.session.token = 'first'; });

describe('real React loading of new workbench screens', () => {
  it('requests a class list once while slow and allows retry after failure', async () => {
    let reject!: (error: Error) => void;
    mocks.classes.mockReturnValueOnce(new Promise((_, no) => { reject = no; })).mockResolvedValueOnce([]);
    render(<TeachingClassesScreen />);
    await waitFor(() => expect(mocks.classes).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('heading', { name: '班级管理' })).toBeTruthy();
    await act(async () => reject(new Error('请求超时')));
    expect(screen.getByText('请求超时')).toBeTruthy();
    await act(async () => screen.getByRole('button', { name: '重试加载' }).click());
    await waitFor(() => expect(screen.getByText('还没有班级')).toBeTruthy());
    expect(mocks.classes).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale class response after an identity/token change', async () => {
    let finish!: (rows: unknown[]) => void;
    mocks.classes.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce([]);
    const view = render(<TeachingClassesScreen />);
    await waitFor(() => expect(mocks.classes).toHaveBeenCalledWith(expect.anything(), 'first', expect.anything()));
    mocks.session.token = 'second';
    view.rerender(<TeachingClassesScreen />);
    await waitFor(() => expect(mocks.classes).toHaveBeenCalledTimes(2));
    await act(async () => finish([{ id: 'private-old', name: '旧账号私有班级', createdByUserId: 'old', teacherIds: [], learnerCount: 0 }]));
    expect(screen.queryByText('旧账号私有班级')).toBeNull();
  });

  it('loads learners and roles from effects without a render loop', async () => {
    mocks.classes.mockResolvedValue([]); mocks.learners.mockResolvedValue([]); mocks.roles.mockResolvedValue([]);
    render(<><TeachingLearnersScreen /><AuthorizationRolesScreen /></>);
    await waitFor(() => expect(mocks.roles).toHaveBeenCalledTimes(1));
    expect(mocks.learners).toHaveBeenCalledTimes(1);
    expect(mocks.classes).toHaveBeenCalledTimes(1);
  });
});
