import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { type ReactNode, useEffect, useState } from 'react';

import { AdminPageCache, isClientDirectory, isDirectAdminEntry, ReadAdminRouteQuery, useAdminRouteIsActive } from './admin-page-cache';

const navigation = vi.hoisted(() => ({ query: new URLSearchParams(), loadClasses: vi.fn() }));
vi.mock('next/navigation', async importOriginal => ({
  ...await importOriginal<typeof import('next/navigation')>(),
  useSearchParams: () => navigation.query,
}));
vi.mock('./teaching-classes-screen', () => ({
  TeachingClassesScreen: ({ initialQuery }: { initialQuery?: string }) => {
    useEffect(() => { navigation.loadClasses(); }, []);
    return <div data-testid="actual-classes" data-query={initialQuery}>班级列表</div>;
  },
}));
vi.mock('./workbench-home-screen', () => ({
  WorkbenchHomeScreen: () => <h1>平台工作台</h1>,
}));

vi.mock('./range-instance-detail-screen', () => ({
  RangeInstanceDetailScreen: ({ rangeId }: { rangeId: string }) => <RetainedPage label={rangeId} />,
}));
vi.mock('./template-editor/template-editor-screen', () => ({
  TemplateEditorScreen: ({ templateId }: { templateId: string }) => <RetainedPage label={templateId} />,
}));

function RetainedPage({ label }: { label: string }) {
  const [count, setCount] = useState(0);

  return (
    <button type="button" onClick={() => setCount((current) => current + 1)}>
      {label}:{count}
    </button>
  );
}

function TestAdminPageCache({ pathname, pages }: { pathname: string; pages: Record<string, ReactNode> }) {
  return (
    <AdminPageCache createPage={(route) => pages[route] ?? null} pathname={pathname}>
      {pages[pathname] ?? null}
    </AdminPageCache>
  );
}

function RouteActivityProbe({ pathname, onActive }: { pathname: string; onActive: (pathname: string) => void }) {
  const isActive = useAdminRouteIsActive(pathname);

  useEffect(() => {
    if (isActive) {
      onActive(pathname);
    }
  }, [isActive, onActive, pathname]);

  return null;
}

describe('AdminPageCache', () => {
  it('opens an instance detail with its return query before commit and reuses it on arrival', async () => {
    const detail = '/admin/ranges/history-1';
    const list = '/admin/ranges?view=history&owner=mine';
    const search = new URLSearchParams({ listReturnTo: list }).toString();
    expect(isDirectAdminEntry(`${detail}?${search}`)).toBe(true);
    expect(isClientDirectory(detail)).toBe(false);
    expect(isDirectAdminEntry(`${detail}/other`)).toBe(false);
    const createPage = (path: string) => path === detail
      ? <ReadAdminRouteQuery>{query => <RetainedPage label={query.get('listReturnTo') ?? ''} />}</ReadAdminRouteQuery>
      : null;
    navigation.query = new URLSearchParams('view=history');
    const view = render(<AdminPageCache pathname="/admin/ranges" previewPath={detail} previewSearch={`?${search}`} createPage={createPage}>
      <p>历史列表</p>
    </AdminPageCache>);
    const preview = within(view.container).getByText(`${list}:0`);
    expect(preview.closest('[inert]')).toBeTruthy();
    expect(within(view.container).getByText('历史列表').closest('[hidden]')).toBeTruthy();
    navigation.query = new URLSearchParams(search);
    view.rerender(<AdminPageCache pathname={detail} createPage={createPage}>{null}</AdminPageCache>);
    expect(within(view.container).getByText(`${list}:0`)).toBe(preview);
    expect(preview.closest('[inert]')).toBeNull();
    view.unmount();
  });

  it('reactivates the source if a pending instance detail is cancelled', async () => {
    const renderRoute = (previewPath?: string) => (
      <AdminPageCache pathname="/admin/other" previewPath={previewPath}><p>列表内容</p></AdminPageCache>
    );
    const view = render(renderRoute());
    const current = within(view.container);
    const source = current.getByText('列表内容');
    view.rerender(renderRoute('/admin/ranges/cancelled'));
    const preview = await current.findByText('cancelled:0');
    expect(preview.closest('[inert]')).toBeTruthy();
    view.rerender(renderRoute());
    expect(preview.closest('[hidden]')).toBeTruthy();
    expect(current.getByText('列表内容')).toBe(source);
    expect(source.closest('[hidden], [inert]')).toBeNull();
    view.unmount();
  });

  it('mounts the destination before commit and keeps the same page through a second navigation', async () => {
    const source = '/admin/teaching/tasks';
    const classes = '/admin/teaching/classes';
    const home = '/admin/workbench';
    const renderRoute = (path: string, preview?: string) => (
      <AdminPageCache pathname={path} previewPath={preview}><p>路由原有内容</p></AdminPageCache>
    );
    navigation.query = new URLSearchParams('search=source');
    const view = render(renderRoute(source));
    view.rerender(renderRoute(source, classes));
    const table = await screen.findByTestId('actual-classes');
    expect(table.dataset.query).toBe('');
    expect(table.closest('[inert]')).toBeTruthy();
    navigation.query = new URLSearchParams();
    view.rerender(renderRoute(classes));
    expect(screen.getByTestId('actual-classes')).toBe(table);
    expect(table.closest('[inert]')).toBeNull();
    view.rerender(renderRoute(classes, home));
    await screen.findByText('平台工作台');
    expect(table.closest('[hidden]')).toBeTruthy();
    expect(screen.queryByText('路由原有内容')).toBeNull();
    view.rerender(renderRoute(classes));
    expect(table.closest('[hidden]')).toBeNull();
    expect(screen.queryByText('平台工作台')).toBeNull();
    expect(navigation.loadClasses).toHaveBeenCalledTimes(1);
  });

  it('keeps the retained instance query when other routes change filters', () => {
    const readQuery = vi.fn((query: Pick<URLSearchParams, 'get'>) => <p>{query.get('view')}</p>);
    const pages = { '/admin/instances': <ReadAdminRouteQuery>{readQuery}</ReadAdminRouteQuery> };
    navigation.query = new URLSearchParams('view=history');
    const view = render(<TestAdminPageCache pathname="/admin/instances" pages={pages} />);
    expect(screen.getByText('history')).toBeTruthy();
    navigation.query = new URLSearchParams('view=mine');
    view.rerender(<TestAdminPageCache pathname="/admin/teaching/classes" pages={pages} />);
    const hiddenCalls = readQuery.mock.calls.length;
    navigation.query = new URLSearchParams('view=platform');
    view.rerender(<TestAdminPageCache pathname="/admin/teaching/classes" pages={pages} />);
    expect(readQuery).toHaveBeenCalledTimes(hiddenCalls);
    expect(readQuery.mock.calls.every(([query]) => query.get('view') === 'history')).toBe(true);
    navigation.query = new URLSearchParams('view=active');
    view.rerender(<TestAdminPageCache pathname="/admin/instances" pages={pages} />);
    expect(screen.getByText('active')).toBeTruthy();
  });

  it('uses destination filters before route commit and keeps the mounted list on arrival', async () => {
    const classes = '/admin/teaching/classes';
    navigation.query = new URLSearchParams('search=previous');
    const view = render(<AdminPageCache pathname="/admin/workbench" previewPath={classes} previewSearch="?search=target&page=2">{null}</AdminPageCache>);
    const current = within(view.container);
    const list = await current.findByTestId('actual-classes');
    expect(list.dataset.query).toBe('search=target&page=2');
    navigation.query = new URLSearchParams('search=target&page=2');
    view.rerender(<AdminPageCache pathname={classes}>{null}</AdminPageCache>);
    expect(current.getByTestId('actual-classes')).toBe(list);
    expect(list.closest('[inert]')).toBeNull();
    view.unmount();
  });

  it('renders the live Next.js route slot only once after visiting a topology editor', async () => {
    const activeRoute = vi.fn();
    function RouteSlot() {
      useEffect(activeRoute, []);
      return <p>当前路由</p>;
    }
    const slot = <RouteSlot />;
    const view = render(<AdminPageCache pathname="/admin/scenarios/scenario%201">{slot}</AdminPageCache>);
    await screen.findByRole('button', { name: 'scenario 1:0' });
    expect(activeRoute).not.toHaveBeenCalled();

    view.rerender(<AdminPageCache pathname="/admin/teaching/classes">{slot}</AdminPageCache>);
    expect(activeRoute).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('当前路由')).toHaveLength(1);
  });

  it('retains the instance detail controller even when the router replaces its child slot', async () => {
    const pathname = '/admin/ranges/range-1';
    const { rerender } = render(<AdminPageCache pathname={pathname}><p>原路由内容</p></AdminPageCache>);
    fireEvent.click(await screen.findByRole('button', { name: 'range-1:0' }));

    rerender(<AdminPageCache pathname="/admin/other"><p>其他页面</p></AdminPageCache>);
    expect(screen.queryByRole('button', { name: 'range-1:1' })).toBeNull();

    rerender(<AdminPageCache pathname={pathname}><p>新的路由内容</p></AdminPageCache>);
    expect(screen.getByRole('button', { name: 'range-1:1' })).toBeTruthy();
  });

  it('audit-ui: mounts a fresh new-template page after returning to the list', () => {
    const view = render(<TestAdminPageCache pathname="/admin/scenarios/new" pages={{
      '/admin/scenarios/new': <RetainedPage label="first draft" />,
    }} />);
    fireEvent.click(screen.getByRole('button', { name: 'first draft:0' }));
    view.rerender(<TestAdminPageCache pathname="/admin/scenarios" pages={{ '/admin/scenarios': <p>list</p> }} />);
    expect(screen.queryByText('first draft:1')).toBeNull();
    view.rerender(<TestAdminPageCache pathname="/admin/scenarios/new" pages={{
      '/admin/scenarios/new': <RetainedPage label="second draft" />,
    }} />);
    expect(screen.getByRole('button', { name: 'second draft:0' })).toBeTruthy();
    view.unmount();
  });
  it('keeps high-frequency list pages, including billing, mounted while another route is active', () => {
    const { rerender } = render(
      <TestAdminPageCache
        pathname="/admin/scenarios"
        pages={{
          '/admin/scenarios': <RetainedPage label="靶场编排" />,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '靶场编排:0' }));
    expect(screen.getByRole('button', { name: '靶场编排:1' })).toBeTruthy();

    rerender(<TestAdminPageCache pathname="/admin/billing" pages={{ '/admin/billing': <RetainedPage label="账单费用" /> }} />);

    expect(screen.getByRole('button', { name: '账单费用:0' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '账单费用:0' }));
    expect(screen.getByRole('button', { name: '账单费用:1' })).toBeTruthy();

    rerender(<TestAdminPageCache pathname="/admin/image-center" pages={{ '/admin/image-center': <RetainedPage label="镜像中心" /> }} />);

    expect(screen.getByRole('button', { name: '镜像中心:0' })).toBeTruthy();

    rerender(<TestAdminPageCache pathname="/admin/billing" pages={{ '/admin/billing': <RetainedPage label="替换账单内容" /> }} />);

    expect(screen.getByRole('button', { name: '账单费用:1' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '替换账单内容:0' })).toBeNull();

    rerender(<TestAdminPageCache pathname="/admin/scenarios" pages={{ '/admin/scenarios': <RetainedPage label="替换内容" /> }} />);

    expect(screen.getByRole('button', { name: '靶场编排:1' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '替换内容:0' })).toBeNull();
  });

  it('keeps dynamic detail workspaces mounted by their full admin route', () => {
    const { rerender } = render(
      <TestAdminPageCache
        pathname="/admin/scenarios/scenario-1"
        pages={{ '/admin/scenarios/scenario-1': <RetainedPage label="拓扑编辑" /> }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '拓扑编辑:0' }));

    rerender(<TestAdminPageCache pathname="/admin/users" pages={{ '/admin/users': <RetainedPage label="用户管理" /> }} />);
    expect(screen.getByRole('button', { name: '用户管理:0' })).toBeTruthy();

    rerender(
      <TestAdminPageCache
        pathname="/admin/scenarios/scenario-1"
        pages={{ '/admin/scenarios/scenario-1': <RetainedPage label="替换编辑器" /> }}
      />,
    );

    expect(screen.getByRole('button', { name: '拓扑编辑:1' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '替换编辑器:0' })).toBeNull();
  });

  it('only activates effects for the visible retained route', () => {
    const activeRoutes: string[] = [];
    const onActive = (pathname: string) => activeRoutes.push(pathname);
    const { rerender } = render(
      <TestAdminPageCache
        pathname="/admin/scenarios"
        pages={{ '/admin/scenarios': <RouteActivityProbe pathname="/admin/scenarios" onActive={onActive} /> }}
      />,
    );

    rerender(
      <TestAdminPageCache
        pathname="/admin/image-center"
        pages={{ '/admin/image-center': <RouteActivityProbe pathname="/admin/image-center" onActive={onActive} /> }}
      />,
    );

    expect(activeRoutes).toEqual(['/admin/scenarios', '/admin/image-center']);

    rerender(
      <TestAdminPageCache
        pathname="/admin/scenarios"
        pages={{ '/admin/scenarios': <RouteActivityProbe pathname="/admin/scenarios" onActive={onActive} /> }}
      />,
    );

    expect(activeRoutes).toEqual(['/admin/scenarios', '/admin/image-center', '/admin/scenarios']);
  });
});
