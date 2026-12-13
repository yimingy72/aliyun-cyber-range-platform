import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AdminSessionPayload, CloudWorkspaceView } from '../../lib/admin-types';

const { assignMock, replaceMock, pushMock, pathnameState, sessionOverrideState, storageEventState, cloudWorkspaceState } = vi.hoisted(() => ({
  assignMock: vi.fn(),
  replaceMock: vi.fn(),
  pushMock: vi.fn(),
  pathnameState: { value: '/admin/scenarios' },
  sessionOverrideState: {
    value: null as {
      token: string | null;
      idToken: string | null;
      refreshToken: string | null;
      profile: AdminSessionPayload['profile'] | null;
      isAdmin: boolean;
      isReady: boolean;
      login: (session: AdminSessionPayload) => void;
      logout: () => void;
    } | null,
  },
  storageEventState: { broadcast: false, queue: [] as Array<{ key: string; oldValue: string | null; newValue: string | null; snapshot: Array<[string, string]> }>, scheduled: false },
  cloudWorkspaceState: { value: null as { profile: AdminSessionPayload['profile'] | null; workspace: CloudWorkspaceView | null;
    isReady: boolean; isSwitching: boolean; error: string | null; retry: () => void; resetSelection: () => void } | null },
}));

const storage = new Map<string, string>();
const oidcStorage = new Map<string, string>();
const fetchMock = vi.fn();

function createJwt(options?: { exp?: number; sub?: string; username?: string; role?: 'admin' | 'user' }) {
  return [
    Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
    Buffer.from(
      JSON.stringify({
        exp: options?.exp ?? Math.floor(Date.now() / 1000) + 3600,
        sub: options?.sub ?? 'admin',
        preferred_username: options?.username ?? 'admin',
        realm_access: { roles: [options?.role ?? 'admin'] },
      }),
    ).toString('base64url'),
    'signature',
  ].join('.');
}

function emitStorageEvent(key: string, oldValue: string | null, newValue: string | null) {
  window.dispatchEvent(
    new StorageEvent('storage', {
      key,
      oldValue,
      newValue,
    }),
  );
}

function replaceStorageSnapshot(snapshot: Array<[string, string]>) {
  storage.clear();

  for (const [key, value] of snapshot) {
    storage.set(key, value);
  }
}

function queueStorageEvent(key: string, oldValue: string | null, newValue: string | null) {
  if (!storageEventState.broadcast) {
    return;
  }

  storageEventState.queue.push({
    key,
    oldValue,
    newValue,
    snapshot: [...storage.entries()],
  });

  if (storageEventState.scheduled) {
    return;
  }

  storageEventState.scheduled = true;

  setTimeout(() => {
    storageEventState.scheduled = false;
    const events = storageEventState.queue.splice(0);
    const finalSnapshot = events.at(-1)?.snapshot ?? [...storage.entries()];

    const dispatchNext = (index: number) => {
      if (index >= events.length) {
        replaceStorageSnapshot(finalSnapshot);
        return;
      }

      const event = events[index];
      replaceStorageSnapshot(event.snapshot);
      emitStorageEvent(event.key, event.oldValue, event.newValue);
      setTimeout(() => {
        dispatchNext(index + 1);
      }, 0);
    };

    dispatchNext(0);
  }, 0);
}

Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      const oldValue = storage.get(key) ?? null;
      storage.set(key, value);
      queueStorageEvent(key, oldValue, value);
    },
    removeItem: (key: string) => {
      const oldValue = storage.get(key) ?? null;
      storage.delete(key);
      if (oldValue !== null) {
        queueStorageEvent(key, oldValue, null);
      }
    },
  },
});

Object.defineProperty(window, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => oidcStorage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      oidcStorage.set(key, value);
    },
    removeItem: (key: string) => {
      oidcStorage.delete(key);
    },
  },
});

Object.defineProperty(window, 'location', {
  configurable: true,
  value: {
    origin: 'http://localhost:3000',
    assign: assignMock,
  },
});

vi.stubGlobal('fetch', fetchMock);

// JSDOM has no Next App Router. Exercise its accepted-navigation callback after modifier checks.
vi.mock('next/link', () => ({ default: React.forwardRef<HTMLAnchorElement, React.ComponentProps<'a'> & {
  prefetch?: boolean; scroll?: boolean; replace?: boolean; onNavigate?: (event: { preventDefault(): void }) => void;
}>(function TestLink({ onNavigate, onClick, prefetch, scroll, replace, ...props }, ref) {
  return <a {...props} ref={ref} onClick={event => {
    onClick?.(event);
    if (!event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0)
      onNavigate?.({ preventDefault: () => event.preventDefault() });
  }} />;
}) }));

vi.mock('next/navigation', () => ({
  usePathname: () => pathnameState.value,
  useRouter: () => ({
    replace: replaceMock,
    push: pushMock,
    prefetch: vi.fn(),
  }),
}));

vi.mock('./admin-page-cache', () => ({
  preloadAdminScreen: vi.fn(),
  isDirectAdminEntry: () => false,
  AdminPageCache: ({
    children,
    pathname,
  }: {
    children: React.ReactNode;
    pathname: string;
  }) => (
    <div className="admin-content-transition" data-route={pathname} data-testid="admin-content-transition">
      {children}
    </div>
  ),
}));

vi.mock('./cloud-workspace-provider', () => ({
  CloudWorkspaceProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useCloudWorkspace: () => cloudWorkspaceState.value,
  cloudProviderLabel: (provider: string) => provider === 'tencent_cloud' ? '腾讯云' : '阿里云',
}));

vi.mock('../../lib/admin-api', async () => ({
  ...await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api'),
  fetchAuthenticatedAdminProfile: async (_url: string, token: string) => {
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    return { id: payload.sub, username: payload.preferred_username, role: payload.realm_access.roles.includes('admin') ? 'admin' : 'user' };
  },
}));

vi.mock('./use-admin-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./use-admin-session')>();

  return {
    ...actual,
    useAdminSession: () => sessionOverrideState.value ?? actual.useAdminSession(),
  };
});

import {
  ADMIN_SESSION_GENERATION_STORAGE_KEY,
  ADMIN_SESSION_STORAGE_KEY,
  clearAdminSession,
  invalidateAdminSessionForLogout,
  writeAdminSession,
} from '../../lib/admin-auth-storage';
import { useLearnerTaskNavigation } from './theory/learner-task-navigation';
import { AdminWorkspaceShell } from './admin-workspace-shell';

function createSession(overrides?: Partial<AdminSessionPayload>): AdminSessionPayload {
  return {
    token: overrides?.token ?? createJwt(),
    idToken: overrides?.idToken,
    refreshToken: overrides?.refreshToken,
    profile: {
      id: overrides?.profile?.id ?? 'admin',
      username: overrides?.profile?.username ?? 'admin',
      role: overrides?.profile?.role ?? 'admin',
      ...overrides?.profile,
    },
  };
}

function clickLinkWithoutBrowserNavigation(link: Element, init?: MouseEventInit) {
  const preventBrowserNavigation = (event: MouseEvent) => event.preventDefault();
  document.addEventListener('click', preventBrowserNavigation);

  try {
    fireEvent.click(link, init);
  } finally {
    document.removeEventListener('click', preventBrowserNavigation);
  }
}

function currentAccountButton() {
  return within(screen.getByLabelText('当前登录用户')).getByRole('button');
}

function openAccountMenu() {
  fireEvent.keyDown(currentAccountButton(), { key: 'Enter' });
  return within(screen.getByRole('menu'));
}

describe('AdminWorkspaceShell', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_PLATFORM_AUTH_MODE', 'legacy');
    vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', 'http://localhost:8080/realms/cyber-range');
    vi.stubEnv('NEXT_PUBLIC_OIDC_CLIENT_ID', 'platform-web');
    assignMock.mockReset();
    replaceMock.mockReset();
    pathnameState.value = '/admin/scenarios';
    sessionOverrideState.value = null;
    cloudWorkspaceState.value = null;
    storageEventState.broadcast = false;
    storageEventState.queue = [];
    storageEventState.scheduled = false;
    storage.clear();
    oidcStorage.clear();
    fetchMock.mockReset();
    clearAdminSession();
    storage.clear();
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.platformTheme;
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('opens the compact navigation drawer', async () => {
    writeAdminSession(createSession());

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    fireEvent.click(screen.getByRole('button', { name: '打开导航' }));

    const navigationDialog = await screen.findByRole('dialog');

    expect(within(navigationDialog).getByTestId('platform-brand-mark').className).toContain('size-6');
    expect(within(navigationDialog).getByRole('link', { name: /编排中心/i }).getAttribute('href')).toBe(
      '/admin/scenarios',
    );
    expect(within(navigationDialog).queryByRole('link', { name: /基础配置/i })).toBeNull();
    const modules = within(navigationDialog).getByRole('navigation', { name: '业务模块' });
    expect(within(modules).getByRole('link', { name: '工作台' }).getAttribute('href')).toBe('/admin/workbench');
    expect(within(modules).getByRole('link', { name: '靶场管理' }).getAttribute('aria-current')).toBe('page');
    expect(within(modules).queryByRole('link', { name: '教学管理' })).toBeNull();
  });

  it('marks a different destination as pending until the pathname reaches it', async () => {
    let arrive!: () => void;
    const flight = new Promise<void>(resolve => { arrive = resolve; });
    pushMock.mockImplementationOnce(() => React.startTransition(async () => { await flight; }));
    writeAdminSession(createSession());
    const { rerender } = render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    clickLinkWithoutBrowserNavigation(screen.getByRole('link', { name: /镜像中心/i }));

    expect(screen.getByRole('link', { name: /镜像中心/i }).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('link', { name: /镜像中心/i }).getAttribute('aria-current')).toBe('page');
    const progress = screen.getByRole('status', { name: '正在打开镜像中心' });
    expect(progress.getAttribute('aria-busy')).toBe('true');
    expect(progress.textContent).toBe('');
    expect(screen.getByText('workspace content').closest('[inert][aria-busy="true"]')).toBeTruthy();
    expect(screen.getByText('workspace content').closest('[hidden]')).toBeNull();
    expect(document.querySelector('.admin-workspace')?.getAttribute('data-route-in-flight')).toBe('true');
    expect(pushMock).toHaveBeenCalledWith('/admin/image-center', { scroll: false });

    pathnameState.value = '/admin/image-center';
    rerender(
      <AdminWorkspaceShell>
        <div>image workspace</div>
      </AdminWorkspaceShell>,
    );

    await act(async () => { arrive(); });
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /镜像中心/i }).getAttribute('aria-busy')).toBeNull();
    });
    expect(screen.getByRole('link', { name: /镜像中心/i }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('admin-content-transition').getAttribute('data-route')).toBe('/admin/image-center');
    expect(screen.getByText('image workspace').closest('[inert]')).toBeNull();
    expect(progress.isConnected).toBe(false);
  });

  it('does not mark the current destination as pending', async () => {
    writeAdminSession(createSession());
    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    const currentLink = screen.getByRole('link', { name: /编排中心/i });
    clickLinkWithoutBrowserNavigation(currentLink);

    expect(screen.getByRole('link', { name: /编排中心/i }).getAttribute('aria-busy')).toBeNull();
  });

  it('keeps the compact navigation drawer open for modified clicks', async () => {
    writeAdminSession(createSession());
    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    fireEvent.click(screen.getByRole('button', { name: '打开导航' }));

    const navigationDialog = await screen.findByRole('dialog');
    clickLinkWithoutBrowserNavigation(within(navigationDialog).getByRole('link', { name: /镜像中心/i }), {
      ctrlKey: true,
    });

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(within(navigationDialog).getByRole('link', { name: /镜像中心/i }).getAttribute('aria-busy')).toBeNull();
  });

  it('shows the admin navigation, including 用户管理 and 账单费用, for admin sessions', async () => {
    writeAdminSession(createSession());

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');

    const sidebarBrand = screen.getByTestId('admin-sidebar-brand');

    const navigation = screen.getByRole('navigation', { name: '后台导航' });
    const navigationLinks = within(navigation).getAllByRole('link').map((link) => link.getAttribute('href'));

    expect(screen.getByText('综合靶场平台')).toBeTruthy();
    expect(within(sidebarBrand).getByTestId('platform-brand-mark').getAttribute('src')).toBe('/brand/platform-mark.svg');
    expect(within(navigation).getByRole('link', { name: /镜像中心/i }).getAttribute('href')).toBe('/admin/image-center');
    expect(within(navigation).getByRole('link', { name: /实例管理/i }).getAttribute('href')).toBe('/admin/instances');
    expect(within(navigation).getByRole('link', { name: /编排中心/i }).getAttribute('href')).toBe('/admin/scenarios');
    expect(within(navigation).getByRole('link', { name: /编排实例/i }).getAttribute('href')).toBe('/admin/ranges');
    expect(within(navigation).getByRole('link', { name: /用户管理/i }).getAttribute('href')).toBe('/admin/users');
    expect(within(navigation).getByRole('link', { name: /账单费用/i }).getAttribute('href')).toBe('/admin/billing');
    expect(within(navigation).queryByRole('link', { name: /基础配置/i })).toBeNull();
    expect(screen.getByRole('navigation', { name: '业务模块' }).querySelector('[aria-current="page"]')?.textContent).toBe('靶场管理');
    expect(navigationLinks).toEqual([
      '/admin/image-center',
      '/admin/instances',
      '/admin/scenarios',
      '/admin/ranges',
      '/admin/users',
      '/admin/billing',
    ]);
    expect(currentAccountButton().textContent).toBe('admin');
    expect(screen.queryByText('运营后台')).toBeNull();

    const identity = screen.getByLabelText('当前登录用户');
    expect(identity.parentElement?.className).toContain('ml-auto');
  });

  it('shows the username and exactly the password and logout menu actions', async () => {
    writeAdminSession(createSession({ profile: { id: 'dual', username: 'lin', role: 'user',
      rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a', workspaceOptional: false, permissions: [],
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read'] }],
      roles: [{ id: 'teacher', name: '老师' }, { id: 'author', name: '靶场制作者' }] } }));
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await screen.findByText('workspace content');
    const account = currentAccountButton();
    expect(account.textContent).toBe('lin');
    expect(account.getAttribute('title')).toBe('lin');
    const menu = openAccountMenu();
    expect(menu.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['修改密码', '退出登录']);
    expect(menu.queryByRole('separator')).toBeNull();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(within(screen.getByRole('navigation', { name: '后台导航' })).queryByRole('link', { name: '个人账号' })).toBeNull();
    expect(within(screen.getByRole('banner')).queryByText(/老师|靶场制作者/)).toBeNull();
  });

  it('selects one learner section by the loaded task kind without remounting an answer', () => {
    const permissions = ['module.assessment.access', 'learning.task.participate'];
    const profile: AdminSessionPayload['profile'] = { id: 'learner', username: '林同学', role: 'user', rbacMode: 'enforce',
      modules: ['assessment'], permissions, permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions }] };
    sessionOverrideState.value = { token: 'learner-session', profile, idToken: null, refreshToken: null,
      isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    function Detail({ kind }: { kind?: 'practice' | 'assessment' }) {
      useLearnerTaskNavigation('task', kind);
      return <input aria-label="作答草稿" />;
    }
    const page = (kind?: 'practice' | 'assessment') => <AdminWorkspaceShell><Detail kind={kind} /></AdminWorkspaceShell>;
    pathnameState.value = '/admin/assessment/task';
    const view = render(page());
    const current = () => within(screen.getByRole('navigation', { name: '后台导航' }))
      .queryAllByRole('link', { current: 'page' }).map(link => link.getAttribute('href'));
    expect(current()).toEqual([]);
    const draft = screen.getByLabelText('作答草稿');
    fireEvent.change(draft, { target: { value: '尚未保存的答案' } });
    for (const [kind, href] of [['practice', '/admin/assessment/practice'], ['assessment', '/admin/assessment']] as const) {
      view.rerender(page(kind));
      expect(current()).toEqual([href]);
      expect(screen.getByLabelText('作答草稿')).toBe(draft);
      expect((draft as HTMLInputElement).value).toBe('尚未保存的答案');
    }
    for (const path of ['/admin/assessment/practice', '/admin/assessment/records', '/admin/assessment']) {
      pathnameState.value = path;
      view.rerender(<AdminWorkspaceShell><div>列表</div></AdminWorkspaceShell>);
      expect(current()).toEqual([path]);
    }
  });

  it('uses the same tabs, icons and account controls through all authorized module routes', () => {
    const profile: AdminSessionPayload['profile'] = {
      id: 'combined', username: 'lin', role: 'user', rbacMode: 'enforce', cloudWorkspaceId: 'space-a',
      modules: ['workbench', 'range', 'teaching', 'assessment'], permissions: [],
      permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: [
        'module.workbench.access', 'module.range.access', 'range.template.read', 'range.image.read',
        'module.teaching.access', 'teaching.class.read', 'module.assessment.access', 'learning.task.participate',
      ] }],
    };
    sessionOverrideState.value = { token: 'combined-token', idToken: null, refreshToken: null, profile,
      isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    const sections = [
      { path: '/admin/workbench', label: '工作台', tone: 'violet' },
      { path: '/admin/scenarios', label: '靶场管理', tone: 'amber' },
      { path: '/admin/teaching/classes', label: '教学管理', tone: 'blue' },
      { path: '/admin/assessment', label: '学习中心', tone: 'green' },
    ];
    const screenContent = <AdminWorkspaceShell><div>module content</div></AdminWorkspaceShell>;
    pathnameState.value = sections[0].path;
    const view = render(screenContent);
    const navigation = screen.getByRole('navigation', { name: '业务模块' });
    const tabs = within(navigation).getAllByRole('link');
    const account = currentAccountButton();
    expect(tabs.map(tab => tab.textContent)).toEqual(sections.map(section => section.label));
    expect(tabs.every(tab => tab.querySelector('svg.admin-module-icon[aria-hidden="true"]'))).toBe(true);

    for (const section of sections) {
      pathnameState.value = section.path;
      view.rerender(<AdminWorkspaceShell><div>module content</div></AdminWorkspaceShell>);
      const shell = navigation.closest('[data-module-shell]');
      expect(shell?.getAttribute('data-area-tone')).toBe(section.tone);
      const sidebar = screen.getByRole('navigation', { name: '后台导航' });
      expect(tabs.map(tab => tab.getAttribute('data-area-tone'))).toEqual(sections.map(item => item.tone));
      for (const link of within(sidebar).getAllByRole('link')) {
        expect(link.closest('[data-area-tone]')).toBe(shell);
        expect(link.classList.contains('admin-section-link')).toBe(true);
        expect(link.querySelector('svg[aria-hidden="true"]')?.getAttribute('width')).toBe('18');
      }
      expect(within(navigation).getAllByRole('link')).toEqual(tabs);
      expect(navigation.querySelector('[aria-current="page"]')?.textContent).toBe(section.label);
      expect(currentAccountButton()).toBe(account);
      expect(screen.getByRole('button', { name: '切换主题' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: '退出登录' })).toBeNull();
    }
  });

  it('groups only granted workbench links and marks the overview as current', async () => {
    pathnameState.value = '/admin/workbench';
    const profile: AdminSessionPayload['profile'] = {
      id: 'manager', username: 'operator', role: 'admin', isPlatformManager: true, rbacMode: 'enforce',
      modules: ['workbench', 'range'], cloudWorkspaceId: 'space-a', permissions: [],
      permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: [
        'module.workbench.access', 'module.range.access', 'iam.user.read', 'range.template.read',
      ] }],
      roles: [{ id: 'manager', name: '平台管理员' }],
    };
    sessionOverrideState.value = { token: 'manager-token', idToken: null, refreshToken: null, profile,
      isAdmin: true, isReady: true, login: vi.fn(), logout: vi.fn() };
    const view = render(<AdminWorkspaceShell><div>workbench content</div></AdminWorkspaceShell>);
    await screen.findByText('workbench content');
    const navigation = within(screen.getByRole('navigation', { name: '后台导航' }));
    expect(within(navigation.getByRole('group', { name: '我的工作台' })).getByRole('link', { name: /工作台总览/ }).getAttribute('aria-current')).toBe('page');
    const platform = within(navigation.getByRole('group', { name: '平台管理' }));
    expect(platform.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['/admin/workbench/audit']);
    expect(screen.getByRole('link', { name: '综合靶场平台首页' }).getAttribute('href')).toBe('/admin/workbench');
    expect(screen.getByRole('link', { name: '工作台' }).querySelector('svg')).toBeTruthy();
    expect(screen.getAllByLabelText('当前登录用户')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '打开导航' }));
    const drawer = within(await screen.findByRole('dialog'));
    const overview = within(drawer.getByRole('group', { name: '我的工作台' })).getByRole('link', { name: '工作台总览' });
    expect(overview.getAttribute('aria-current')).toBe('page');
    expect(overview.classList.contains('admin-section-link')).toBe(true);
    fireEvent.keyDown(overview, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    pathnameState.value = '/admin/scenarios';
    view.rerender(<AdminWorkspaceShell><div>range content</div></AdminWorkspaceShell>);
    expect(screen.queryByRole('group', { name: '我的工作台' })).toBeNull();
    expect(document.querySelector('[data-workbench-shell]')).toBeNull();
  });

  it('removes an empty sidebar by available links and restores it when navigation becomes usable', () => {
    pathnameState.value = '/admin/account';
    const profile: AdminSessionPayload['profile'] = { id: 'member', username: 'member', role: 'user', rbacMode: 'enforce',
      modules: [], workspaceOptional: true, permissions: [], permissionGrants: [], accountLifecycle: 'staff' };
    const state = { token: 'member-token', idToken: null, refreshToken: null, profile,
      isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    sessionOverrideState.value = state;
    cloudWorkspaceState.value = { profile: null, workspace: null, isReady: false, isSwitching: false,
      error: null, retry: vi.fn(), resetSelection: vi.fn() };
    const view = render(<AdminWorkspaceShell><div>account content</div></AdminWorkspaceShell>);
    expect(document.querySelector('.admin-sidebar')).toBeTruthy();
    cloudWorkspaceState.value = { ...cloudWorkspaceState.value, profile, isReady: true };
    view.rerender(<AdminWorkspaceShell><div>account content</div></AdminWorkspaceShell>);
    expect(document.querySelector('.admin-sidebar')).toBeNull();
    expect(document.querySelector('.admin-workspace')?.getAttribute('data-navigation')).toBe('empty');
    expect(screen.queryByRole('button', { name: '打开导航' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: '业务模块' })).toBeNull();
    expect(screen.getByText('综合靶场平台')).toBeTruthy();

    sessionOverrideState.value = { ...state, profile: { ...profile, modules: ['range'], cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.template.read'] }] } };
    cloudWorkspaceState.value = { ...cloudWorkspaceState.value, profile: sessionOverrideState.value.profile };
    view.rerender(<AdminWorkspaceShell><div>account content</div></AdminWorkspaceShell>);
    expect(document.querySelector('.admin-sidebar')).toBeTruthy();
    expect(document.querySelector('.admin-workspace')?.hasAttribute('data-navigation')).toBe(false);
    expect(screen.getByRole('navigation', { name: '后台导航' })).toBeTruthy();
  });

  it('uses a legal module landing and blocks a deeper page without the required current-scope permission', async () => {
    pathnameState.value = '/admin/scenarios/example';
    const observer: AdminSessionPayload['profile'] = { id: 'observer', username: '观察员', role: 'user',
      rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'space-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.range.access', 'range.instance.read', 'range.job.read'] }] };
    sessionOverrideState.value = { token: 'observer-token', idToken: null, refreshToken: null, profile: observer,
      isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    render(<AdminWorkspaceShell><div>protected topology</div></AdminWorkspaceShell>);
    expect(screen.getByRole('status').textContent).toContain('当前账号没有此页面的访问权限');
    expect(screen.queryByText('protected topology')).toBeNull();
    expect(screen.getByRole('link', { name: '返回可用页面' }).getAttribute('href')).toBe('/admin/instances');
    expect(within(screen.getByRole('navigation', { name: '业务模块' })).getByRole('link', { name: '靶场管理' }).getAttribute('href')).toBe('/admin/instances');
    expect(within(screen.getByRole('navigation', { name: '后台导航' })).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(['/admin/instances']);
  });

  it('discards retained page state when effective modules change for the same identity and space', () => {
    pathnameState.value = '/admin/workbench';
    const profile: AdminSessionPayload['profile'] = { id: 'staff', username: 'staff', role: 'user', rbacMode: 'enforce',
      modules: ['workbench', 'range'], cloudWorkspaceId: 'space-a', permissionGrants: [
        { scopeType: 'workspace', scopeId: 'space-a', permissions: ['module.workbench.access', 'module.range.access', 'range.template.read'] },
      ] };
    sessionOverrideState.value = { token: 'staff-token', idToken: null, refreshToken: null, profile,
      isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    function Draft() {
      const [value, setValue] = React.useState('');
      return <input aria-label="cached draft" value={value} onChange={event => setValue(event.target.value)} />;
    }
    const view = render(<AdminWorkspaceShell><Draft /></AdminWorkspaceShell>);
    fireEvent.change(screen.getByLabelText('cached draft'), { target: { value: 'old range selection' } });
    sessionOverrideState.value = { ...sessionOverrideState.value, profile: { ...profile, modules: ['workbench'] } };
    view.rerender(<AdminWorkspaceShell><Draft /></AdminWorkspaceShell>);
    expect(screen.getByLabelText('cached draft')).toHaveProperty('value', '');
    expect(screen.queryByRole('link', { name: '靶场管理' })).toBeNull();
  });

  it('仅标记桌面拓扑创建和编辑路由为沉浸式编辑页', async () => {
    writeAdminSession(createSession());

    for (const [pathname, expected] of [
      ['/admin/scenarios/new', 'true'],
      ['/admin/scenarios/example-id', 'true'],
      ['/admin/scenarios', null],
      ['/admin/image-center', null],
    ] as const) {
      pathnameState.value = pathname;
      const { unmount } = render(
        <AdminWorkspaceShell>
          <div>workspace content</div>
        </AdminWorkspaceShell>,
      );

      await screen.findByText('workspace content');
      expect(document.querySelector('.admin-workspace')?.getAttribute('data-topology-editor')).toBe(expected);
      expect(screen.getByRole('banner')).toBeTruthy();

      unmount();
    }
  });

  it('hides 用户管理 for regular users and shows their identity in the topbar', async () => {
    writeAdminSession(
      createSession({
        token: 'user-token',
        profile: {
          id: 'user-alice',
          username: 'alice',
          role: 'user',
        },
      }),
    );

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');

    expect(currentAccountButton().textContent).toBe('alice');
    expect(screen.queryByRole('link', { name: /用户管理/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /账单费用/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /基础配置/i })).toBeNull();
  });

  it.each(['cel', 'data-dense'].flatMap(theme => ([
    { username: 'teacher', pathname: '/admin/teaching/classes', modules: ['teaching'] },
    { username: 'author', pathname: '/admin/scenarios', modules: ['range'] },
    { username: 'learner', pathname: '/admin/account', modules: [] },
  ] as const).map(account => ({ ...account, theme }))))('hides workspace labels and selectors from the fixed $username account in $theme', async ({ theme, username, pathname, modules }) => {
    document.documentElement.dataset.platformTheme = theme;
    pathnameState.value = pathname;
    const member: AdminSessionPayload['profile'] = { id: username, username, role: 'user', isPlatformManager: false,
      rbacMode: 'enforce', modules: [...modules], cloudWorkspaceId: 'hidden-account-resource',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'hidden-account-resource', permissions: [
        'module.teaching.access', 'teaching.class.read', 'module.range.access', 'range.template.read',
      ] }] };
    sessionOverrideState.value = { token: 'member-token', idToken: null, refreshToken: null, profile: member,
      isAdmin: false, isReady: true, login: vi.fn(), logout: vi.fn() };
    cloudWorkspaceState.value = { profile: member, isReady: true, isSwitching: false, error: null, retry: vi.fn(), resetSelection: vi.fn(),
      workspace: { id: 'hidden-account-resource', displayName: '固定空间名称', provider: 'alibaba_cloud', accountUid: 'private-account-uid',
        isReadOnly: false, activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: true, imageImport: true, billingSync: true } } };
    render(<AdminWorkspaceShell><div>member content</div></AdminWorkspaceShell>);
    await screen.findByText('member content');
    expect(screen.queryByLabelText('当前云账号工作空间')).toBeNull();
    expect(screen.queryByLabelText('教学空间选择')).toBeNull();
    expect(screen.queryByText('固定空间名称')).toBeNull();
    expect(screen.queryByText(/private-account-uid/)).toBeNull();
    expect(document.querySelector('.cel-sidebar-workspace')).toBeNull();
    expect(screen.queryByRole('combobox', { name: '选择教学空间' })).toBeNull();
  });

  it('omits workspace labels from administrator navigation and shows members a recovery action', async () => {
    const manager: AdminSessionPayload['profile'] = { id: 'root', username: 'admin', role: 'admin', isPlatformManager: true };
    sessionOverrideState.value = { token: 'admin-token', idToken: null, refreshToken: null, profile: manager,
      isAdmin: true, isReady: true, login: vi.fn(), logout: vi.fn() };
    cloudWorkspaceState.value = { profile: manager, isReady: true, isSwitching: false, error: null, retry: vi.fn(), resetSelection: vi.fn(),
      workspace: { id: 'admin-space', displayName: '管理员空间', provider: 'alibaba_cloud', accountUid: '111', isReadOnly: false,
        activeCloudAccountContextId: null, contexts: [], capabilities: { provisioning: true, imageImport: true, billingSync: true } } };
    const view = render(<AdminWorkspaceShell><div>manager content</div></AdminWorkspaceShell>);
    expect(screen.queryByLabelText('当前云账号工作空间')).toBeNull();
    expect(screen.queryByText('管理员空间')).toBeNull();
    expect(screen.queryByTitle('管理员空间 · 111')).toBeNull();
    const member = { ...manager, username: 'teacher', role: 'user' as const, isPlatformManager: false };
    sessionOverrideState.value = { ...sessionOverrideState.value, profile: member, isAdmin: false };
    cloudWorkspaceState.value = { ...cloudWorkspaceState.value, profile: member, workspace: null, isReady: false,
      error: '云空间 private-A 不可访问，请重新选择工作空间' };
    view.rerender(<AdminWorkspaceShell><div>member content</div></AdminWorkspaceShell>);
    expect(screen.getByRole('alert').textContent).toContain('账号配置加载失败，请重试或联系管理员。');
    expect(screen.queryByText(/private-A/)).toBeNull();
    expect(screen.queryByRole('button', { name: /工作空间/ })).toBeNull();
    expect(screen.getByRole('button', { name: '重试加载' })).toBeTruthy();
  });

  it('ends the Keycloak browser session when the user explicitly logs out', async () => {
    writeAdminSession(createSession({ idToken: 'id-token-hint' }));
    window.sessionStorage.setItem('aliyun-cyber-range-admin-oidc-state', 'stale-state');
    window.sessionStorage.setItem('aliyun-cyber-range-admin-oidc-code-verifier', 'stale-code-verifier');

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    fireEvent.click(openAccountMenu().getByRole('menuitem', { name: '退出登录' }));

    expect(window.localStorage.getItem('aliyun-cyber-range-admin-session')).toBeNull();
    expect(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-state')).toBeNull();
    expect(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-code-verifier')).toBeNull();
    expect(assignMock).toHaveBeenCalledTimes(1);

    const logoutUrl = new URL(String(assignMock.mock.calls[0][0]));
    expect(logoutUrl.origin + logoutUrl.pathname).toBe(
      'http://localhost:8080/realms/cyber-range/protocol/openid-connect/logout',
    );
    expect(logoutUrl.searchParams.get('client_id')).toBe('platform-web');
    expect(logoutUrl.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:3000/admin/login');
    expect(logoutUrl.searchParams.get('id_token_hint')).toBe('id-token-hint');
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('keeps the login route outside the workspace shell', () => {
    pathnameState.value = '/admin/login';

    render(
      <AdminWorkspaceShell>
        <div>login screen</div>
      </AdminWorkspaceShell>,
    );

    expect(screen.getByText('login screen')).toBeTruthy();
    expect(screen.queryByText('综合靶场平台')).toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('keeps the oidc callback route outside the workspace shell', () => {
    pathnameState.value = '/admin/callback';

    render(
      <AdminWorkspaceShell>
        <div>callback screen</div>
      </AdminWorkspaceShell>,
    );

    expect(screen.getByText('callback screen')).toBeTruthy();
    expect(screen.queryByText('综合靶场平台')).toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('renders a stable recovery skeleton while the protected session is hydrating', () => {
    sessionOverrideState.value = {
      token: null,
      idToken: null,
      refreshToken: null,
      profile: null,
      isAdmin: false,
      isReady: false,
      login: vi.fn(),
      logout: vi.fn(),
    };

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    expect(screen.getByLabelText('正在恢复管理会话')).toBeTruthy();
    expect(screen.queryByText('workspace content')).toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('redirects unauthenticated users to login with the requested page and filter', async () => {
    pathnameState.value = '/admin/teaching/content';
    vi.stubGlobal('location', { ...window.location, search: '?view=mine-papers&search=100', hash: '' });
    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/admin/login?returnTo=%2Fadmin%2Fteaching%2Fcontent%3Fview%3Dmine-papers%26search%3D100');
    });
  });

  it('renders a stable renewal skeleton while an expiring valid session is refreshing', async () => {
    sessionOverrideState.value = {
      token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }),
      idToken: null,
      refreshToken: 'refresh-token-1',
      profile: {
        id: 'admin',
        username: 'admin',
        role: 'admin',
      },
      isAdmin: true,
      isReady: true,
      login: vi.fn(),
      logout: vi.fn(),
    };
    fetchMock.mockReturnValue(new Promise<Response>(() => undefined));

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    expect(screen.getByLabelText('正在续期管理会话')).toBeTruthy();
    expect(screen.queryByText('workspace content')).toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('keeps unsaved workspace state mounted throughout a background token renewal', async () => {
    let completeRenewal!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { completeRenewal = resolve; }));
    writeAdminSession(createSession({ refreshToken: 'refresh-token-1' }));
    const mount = vi.fn();
    function DraftEditor() {
      const [draft, setDraft] = React.useState('');
      React.useEffect(() => { mount(); }, []);
      return <input aria-label="未保存拓扑" value={draft} onChange={(event) => setDraft(event.target.value)} />;
    }
    render(<AdminWorkspaceShell><DraftEditor /></AdminWorkspaceShell>);
    fireEvent.change(await screen.findByLabelText('未保存拓扑'), { target: { value: '尚未保存的修改' } });

    act(() => {
      writeAdminSession(createSession({ token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }), refreshToken: 'refresh-token-1' }));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect((screen.getByLabelText('未保存拓扑') as HTMLInputElement).value).toBe('尚未保存的修改');
    expect(screen.getByRole('status', { name: '正在续期管理会话' }).textContent).toBe('');
    await act(async () => {
      completeRenewal(new Response(JSON.stringify({ access_token: createJwt(), refresh_token: 'refresh-token-2' }), { status: 200 }));
    });
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect((screen.getByLabelText('未保存拓扑') as HTMLInputElement).value).toBe('尚未保存的修改');
    expect(mount).toHaveBeenCalledOnce();
  });

  it('does not redirect when another tab rewrites the stored session', async () => {
    writeAdminSession(createSession());

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    expect(replaceMock).not.toHaveBeenCalled();

    storageEventState.broadcast = true;

    writeAdminSession(
      createSession({
        token: 'user-token',
        profile: {
          id: 'user-alice',
          username: 'alice',
          role: 'user',
        },
      }),
    );

    await waitFor(() => {
      expect(currentAccountButton()).toBeTruthy();
    });

    expect(screen.queryByRole('link', { name: /用户管理/i })).toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('ends the Keycloak browser session when the user explicitly logs out', async () => {
    writeAdminSession(createSession({ idToken: 'id-token-hint' }));
    window.sessionStorage.setItem('aliyun-cyber-range-admin-oidc-state', 'stale-state');
    window.sessionStorage.setItem('aliyun-cyber-range-admin-oidc-code-verifier', 'stale-code-verifier');

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await screen.findByText('workspace content');
    fireEvent.click(openAccountMenu().getByRole('menuitem', { name: '退出登录' }));

    expect(window.localStorage.getItem('aliyun-cyber-range-admin-session')).toBeNull();
    expect(Number(window.localStorage.getItem(ADMIN_SESSION_GENERATION_STORAGE_KEY))).toBeGreaterThan(0);
    expect(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-state')).toBeNull();
    expect(window.sessionStorage.getItem('aliyun-cyber-range-admin-oidc-code-verifier')).toBeNull();
    expect(assignMock).toHaveBeenCalledTimes(1);

    const logoutUrl = new URL(String(assignMock.mock.calls[0][0]));
    expect(logoutUrl.origin + logoutUrl.pathname).toBe(
      'http://localhost:8080/realms/cyber-range/protocol/openid-connect/logout',
    );
    expect(logoutUrl.searchParams.get('client_id')).toBe('platform-web');
    expect(logoutUrl.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:3000/admin/login');
    expect(logoutUrl.searchParams.get('id_token_hint')).toBe('id-token-hint');
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('does not restore a refreshed session after explicit logout', async () => {
    const now = Date.now();
    const dateNowMock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let resolveRefresh: (response: Response) => void = () => undefined;

    try {
      writeAdminSession(
        createSession({
          token: createJwt({ exp: Math.floor((now + 120_000) / 1000) }),
          idToken: 'original-id-token',
          refreshToken: 'refresh-token-1',
        }),
      );
      fetchMock.mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        }),
      );

      render(
        <AdminWorkspaceShell>
          <div>workspace content</div>
        </AdminWorkspaceShell>,
      );

      await screen.findByText('workspace content');
      const logoutButton = openAccountMenu().getByRole('menuitem', { name: '退出登录' });

      dateNowMock.mockReturnValue(now + 61_000);
      window.dispatchEvent(new Event('focus'));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fireEvent.click(logoutButton);

      resolveRefresh(
        new Response(
          JSON.stringify({
            access_token: createJwt({
              exp: Math.floor((now + 3_600_000) / 1000),
              sub: 'renewed-user',
              username: 'renewed',
              role: 'user',
            }),
            id_token: 'renewed-id-token',
            refresh_token: 'refresh-token-2',
          }),
          { status: 200 },
        ),
      );

      await waitFor(() => {
        expect(screen.queryByLabelText('正在续期管理会话')).toBeNull();
      });

      expect(window.localStorage.getItem('aliyun-cyber-range-admin-session')).toBeNull();
      expect(assignMock).toHaveBeenCalledTimes(1);
      expect(replaceMock).not.toHaveBeenCalled();
    } finally {
      dateNowMock.mockRestore();
    }
  });

  it('keeps a newer login when a previous tab receives a failed refresh', async () => {
    let finish!: (response: Response) => void;
    writeAdminSession(createSession({ token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }), refreshToken: 'old-refresh' }));
    fetchMock.mockReturnValue(new Promise<Response>(resolve => { finish = resolve; }));
    render(<AdminWorkspaceShell><div>workspace content</div></AdminWorkspaceShell>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    act(() => writeAdminSession(createSession({ refreshToken: 'new-refresh' })));
    await act(async () => { finish(new Response(null, { status: 401 })); });
    expect(JSON.parse(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY) ?? '{}').refreshToken).toBe('new-refresh');
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('does not restore a refreshed session after another tab clears it', async () => {
    let resolveRefresh: (response: Response) => void = () => undefined;

    writeAdminSession(
      createSession({
        token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }),
        idToken: 'original-id-token',
        refreshToken: 'refresh-token-1',
      }),
    );
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      }),
    );

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    invalidateAdminSessionForLogout();

    resolveRefresh(
      new Response(
        JSON.stringify({
          access_token: createJwt({
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: 'renewed-user',
            username: 'renewed',
            role: 'user',
          }),
          id_token: 'renewed-id-token',
          refresh_token: 'refresh-token-2',
        }),
        { status: 200 },
      ),
    );

    await waitFor(() => {
      expect(screen.queryByLabelText('正在续期管理会话')).toBeNull();
    });

    expect(window.localStorage.getItem(ADMIN_SESSION_STORAGE_KEY)).toBeNull();
    expect(screen.queryByText('renewed')).toBeNull();
  });

  it('refreshes expiring sessions before rendering the workspace', async () => {
    writeAdminSession(
      createSession({
        token: createJwt({ exp: Math.floor(Date.now() / 1000) + 30 }),
        idToken: 'original-id-token',
        refreshToken: 'refresh-token-1',
      }),
    );
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: createJwt({
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: 'renewed-user',
            username: 'renewed',
            role: 'user',
          }),
          refresh_token: 'refresh-token-2',
        }),
        { status: 200 },
      ),
    );

    render(
      <AdminWorkspaceShell>
        <div>workspace content</div>
      </AdminWorkspaceShell>,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    await screen.findByText('workspace content');

    expect(currentAccountButton().textContent).toBe('renewed');
    expect(JSON.parse(window.localStorage.getItem('aliyun-cyber-range-admin-session') ?? '{}').idToken).toBe(
      'original-id-token',
    );
    expect(replaceMock).not.toHaveBeenCalled();
  });
});
