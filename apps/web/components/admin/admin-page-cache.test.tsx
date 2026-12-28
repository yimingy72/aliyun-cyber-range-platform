import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ReactNode, useEffect, useState } from 'react';
import { AdminPageCache, ReadAdminRouteQuery, useAdminRouteIsActive } from './admin-page-cache';

const navigation = vi.hoisted(() => ({ query: new URLSearchParams() }));
vi.mock('next/navigation', async importOriginal => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useSearchParams: () => navigation.query,
}));
vi.mock('./range-instance-detail-screen', () => ({
  RangeInstanceDetailScreen: ({ rangeId }: { rangeId: string }) => <RetainedPage label={rangeId} />,
}));
vi.mock('./template-editor/template-editor-screen', () => ({
  TemplateEditorScreen: ({ templateId }: { templateId: string }) => <RetainedPage label={templateId} />,
}));

function RetainedPage({ label }: { label: string }) {
  const [count, setCount] = useState(0);
  return <button type="button" onClick={() => setCount(c => c + 1)}>{label}:{count}</button>;
}
function TestCache({ pathname, pages }: { pathname: string; pages: Record<string, ReactNode> }) {
  return <AdminPageCache createPage={route => pages[route] ?? null} pathname={pathname}>{pages[pathname] ?? null}</AdminPageCache>;
}
function RouteActivityProbe({ pathname, onActive }: { pathname: string; onActive: (p: string) => void }) {
  const active = useAdminRouteIsActive(pathname);
  useEffect(() => { if (active) onActive(pathname); }, [active, onActive, pathname]);
  return null;
}

afterEach(cleanup);

describe('AdminPageCache core contracts', () => {
  it('mounts the live route slot once after visiting a topology editor and retains dynamic detail state', async () => {
    const activeRoute = vi.fn();
    function Slot() { useEffect(activeRoute, []); return <p>当前路由</p>; }
    const slot = <Slot />;
    const view = render(<AdminPageCache pathname="/admin/scenarios/scenario%201">{slot}</AdminPageCache>);
    fireEvent.click(await screen.findByRole('button', { name: 'scenario 1:0' }));
    expect(activeRoute).not.toHaveBeenCalled();

    view.rerender(<AdminPageCache pathname="/admin/teaching/classes">{slot}</AdminPageCache>);
    expect(activeRoute).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('当前路由')).toHaveLength(1);

    view.rerender(<AdminPageCache pathname="/admin/scenarios/scenario%201">{slot}</AdminPageCache>);
    expect(screen.getByRole('button', { name: 'scenario 1:1' })).toBeTruthy();
  });

  it('isolates retained route query from unrelated route filters', () => {
    const readQuery = vi.fn((query: Pick<URLSearchParams, 'get'>) => <p>{query.get('view')}</p>);
    const pages = { '/admin/instances': <ReadAdminRouteQuery>{readQuery}</ReadAdminRouteQuery> };
    navigation.query = new URLSearchParams('view=history');
    const view = render(<TestCache pathname="/admin/instances" pages={pages} />);
    expect(screen.getByText('history')).toBeTruthy();
    navigation.query = new URLSearchParams('view=mine');
    view.rerender(<TestCache pathname="/admin/teaching/classes" pages={pages} />);
    expect(readQuery.mock.calls.every(([query]) => query.get('view') === 'history')).toBe(true);
    navigation.query = new URLSearchParams('view=active');
    view.rerender(<TestCache pathname="/admin/instances" pages={pages} />);
    expect(screen.getByText('active')).toBeTruthy();
  });

  it('mounts a fresh /admin/scenarios/new draft on return and only activates visible route effects', () => {
    const view = render(<TestCache pathname="/admin/scenarios/new" pages={{ '/admin/scenarios/new': <RetainedPage label="first" /> }} />);
    fireEvent.click(screen.getByRole('button', { name: 'first:0' }));
    view.rerender(<TestCache pathname="/admin/scenarios" pages={{ '/admin/scenarios': <p>list</p> }} />);
    view.rerender(<TestCache pathname="/admin/scenarios/new" pages={{ '/admin/scenarios/new': <RetainedPage label="second" /> }} />);
    expect(screen.getByRole('button', { name: 'second:0' })).toBeTruthy();
    cleanup();

    const active: string[] = [];
    const onActive = (p: string) => active.push(p);
    const probe = render(<TestCache pathname="/admin/scenarios" pages={{ '/admin/scenarios': <RouteActivityProbe pathname="/admin/scenarios" onActive={onActive} /> }} />);
    probe.rerender(<TestCache pathname="/admin/image-center" pages={{ '/admin/image-center': <RouteActivityProbe pathname="/admin/image-center" onActive={onActive} /> }} />);
    probe.rerender(<TestCache pathname="/admin/scenarios" pages={{ '/admin/scenarios': <RouteActivityProbe pathname="/admin/scenarios" onActive={onActive} /> }} />);
    expect(active).toEqual(['/admin/scenarios', '/admin/image-center', '/admin/scenarios']);
  });
});
