'use client';

import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { ReadonlyURLSearchParams, useSearchParams } from 'next/navigation';

import { resolveAdminApiBaseUrl } from '../../lib/admin-api-base-url';
import { isKeycloakAuthMode } from '../../lib/runtime-config';
import { contentCatalogSurface } from '../../lib/teaching-content-paths';
import { AdminContentTransition } from './admin-content-transition';
import { RangeInstanceDetailLoading } from './range-instance-detail-loading';
import { deferAdminScreen } from './shared/defer-admin-screen';

const UsersScreenEntry = deferAdminScreen(() => import('./users-screen').then(module => module.UsersScreen));

// Retain mounted page state without bundling every workspace into the common shell.
const retainedScreens = {
  '/admin/image-center': deferAdminScreen(() => import('./image-center-screen').then(module => module.ImageCenterScreen)),
  '/admin/instances': deferAdminScreen(() => import('./single-instances-screen').then(module => module.SingleInstancesScreen)),
  '/admin/scenarios': deferAdminScreen(() => import('./templates-screen').then(module => module.TemplatesScreen)),
  '/admin/ranges': deferAdminScreen(() => import('./range-instances-screen').then(module => module.RangeInstancesScreen)),
  '/admin/billing': deferAdminScreen(() => import('./billing-screen').then(module => module.BillingScreen)),
  '/admin/settings/cloud': deferAdminScreen(() => import('./settings/settings-screen').then(module => module.SettingsScreen)),
  '/admin/workbench/settings': deferAdminScreen(() => import('./settings/settings-screen').then(module => module.SettingsScreen)),
};

function retainedScreenFor(pathname: string) {
  if (pathname === '/admin/users') {
    return isKeycloakAuthMode() ? null : UsersScreenEntry;
  }
  return Object.hasOwn(retainedScreens, pathname)
    ? retainedScreens[pathname as keyof typeof retainedScreens]
    : null;
}
// These module entry points can start reading the destination before the Router's flight response arrives.
const WorkbenchEntry = deferAdminScreen(() => import('./workbench-home-screen').then(module => module.WorkbenchHomeScreen));
const ClassesEntry = deferAdminScreen<{ initialQuery?: string; routeReady?: boolean }>(() => import('./teaching-classes-screen').then(module => module.TeachingClassesScreen));
const AssessmentEntry = deferAdminScreen(() => import('./theory/learner-assessment').then(module => module.LearnerAssessment));
const AccountsEntry = deferAdminScreen<{ initialQuery?: string; routeReady?: boolean }>(() => import('./platform-accounts-screen').then(module => module.PlatformAccountsScreen));
const TasksEntry = deferAdminScreen(() => import('./theory/teacher-tasks').then(module => module.TeacherTasks));
const rangeDetailRoute = /^\/admin\/ranges\/([^/]+)$/;
const moduleEntries = { '/admin/workbench': WorkbenchEntry, '/admin/teaching/classes': ClassesEntry, '/admin/assessment': AssessmentEntry,
  '/admin/assessment/practice': AssessmentEntry, '/admin/workbench/accounts': AccountsEntry, '/admin/teaching/tasks': TasksEntry };
export function isDirectAdminEntry(href: string) {
  const path = href.split(/[?#]/, 1)[0]!;
  return Object.hasOwn(moduleEntries, path) || Boolean(retainedScreenFor(href)) || rangeDetailRoute.test(path);
}
// These route leaves render only the client screen in this shared admin layout.
// Detail pages, nested layouts and server-owned routes still go through Next navigation.
export function isClientDirectory(path: string) {
  return Object.hasOwn(moduleEntries, path) || ['/admin/instances', '/admin/ranges', '/admin/scenarios', '/admin/image-center'].includes(path);
}
const templateEditorRoute = /^\/admin\/scenarios\/(?!new$)([^/]+)$/;
const RETAINED_DETAIL_LIMIT = 2;
const RangeInstanceDetailScreen = deferAdminScreen(() => import('./range-instance-detail-screen').then(module => module.RangeInstanceDetailScreen), RangeInstanceDetailLoading);
const TemplateEditorScreen = deferAdminScreen(() => import('./template-editor/template-editor-screen').then(module => module.TemplateEditorScreen));
const AdminRouteActivityContext = createContext<string | null | undefined>(undefined);
export type AdminRouteQuery = ReturnType<typeof useSearchParams>;
const AdminRouteQueryContext = createContext<AdminRouteQuery | undefined>(undefined);

export function preloadAdminScreen(pathname: string) {
  const screen = Object.hasOwn(moduleEntries, pathname) ? moduleEntries[pathname as keyof typeof moduleEntries] : retainedScreenFor(pathname)
    ?? (rangeDetailRoute.test(pathname) ? RangeInstanceDetailScreen
      : templateEditorRoute.test(pathname) ? TemplateEditorScreen : null);
  // Navigation will retry through the lazy screen if a speculative import fails.
  void screen?.preload().catch(() => undefined);
}

function createRetainedAdminPage(pathname: string) {
  const apiBaseUrl = resolveAdminApiBaseUrl();
  const Screen = retainedScreenFor(pathname);
  if (Screen) return <Screen apiBaseUrl={apiBaseUrl} />;
  try {
    const rangeId = rangeDetailRoute.exec(pathname)?.[1];
    if (rangeId) return <RangeInstanceDetailScreen apiBaseUrl={apiBaseUrl} rangeId={decodeURIComponent(rangeId)} />;
    const templateId = templateEditorRoute.exec(pathname)?.[1];
    if (templateId) return <TemplateEditorScreen apiBaseUrl={apiBaseUrl} templateId={decodeURIComponent(templateId)} />;
  } catch {
    return null;
  }
  return null;
}

export function useAdminRouteIsActive(pathname: string) {
  const routeActivity = useContext(AdminRouteActivityContext);

  return routeActivity === undefined || routeActivity === pathname;
}

export function useAdminEntryQuery() {
  const live = useSearchParams();
  return useContext(AdminRouteQueryContext) ?? live;
}

export function useAdminPageIsVisible() {
  return useContext(AdminRouteActivityContext) !== null;
}

type RouteQueryReader = { children: (query: AdminRouteQuery) => ReactNode };

function LiveAdminRouteQuery({ children }: RouteQueryReader) {
  return children(useSearchParams());
}

export function ReadAdminRouteQuery({ children }: RouteQueryReader) {
  const query = useContext(AdminRouteQueryContext);
  return query === undefined ? <LiveAdminRouteQuery>{children}</LiveAdminRouteQuery> : children(query);
}

const RetainedAdminPage = memo(function RetainedAdminPage({ route, active, page, query, awaitingRoute, surfaceKey = route }: {
  route: string;
  active: boolean;
  page: ReactNode;
  awaitingRoute?: boolean;
  query?: AdminRouteQuery;
  surfaceKey?: string;
}) {
  const lastActiveQuery = useRef(query);
  if (active) lastActiveQuery.current = query;
  return (
    <AdminRouteActivityContext.Provider value={active ? route : null}>
      <AdminRouteQueryContext.Provider value={lastActiveQuery.current}>
        <AdminContentTransition awaitingRoute={awaitingRoute} hidden={!active} pathname={route} surfaceKey={surfaceKey} testId={active ? 'admin-content-transition' : null}>
          {page}
        </AdminContentTransition>
      </AdminRouteQueryContext.Provider>
    </AdminRouteActivityContext.Provider>
  );
});

export type AdminPageCacheProps = {
  pathname: string;
  children: ReactNode;
  previewPath?: string;
  previewSearch?: string;
  clientDirectories?: boolean;
  createPage?: (pathname: string) => ReactNode | null;
};

export const AdminPageCache = memo(function AdminPageCache({
  pathname,
  children,
  previewPath,
  previewSearch = '',
  clientDirectories = false,
  createPage = createRetainedAdminPage,
}: AdminPageCacheProps) {
  const query = useSearchParams();
  const destination = previewPath ?? pathname;
  const waiting = Boolean(previewPath && previewPath !== pathname);
  const displayedQuery = useMemo(() => waiting ? new ReadonlyURLSearchParams(previewSearch) : query, [query, waiting, previewSearch]);
  // Keep a mounted entry when its router slot arrives, including while the next destination is pending.
  const mountedEntries = useRef<readonly string[]>([]);
  const earlyEntries = (waiting ? [pathname, destination] : [pathname]).filter(route =>
    Object.hasOwn(moduleEntries, route) && (clientDirectories || route === previewPath || mountedEntries.current.includes(route)));
  useLayoutEffect(() => { mountedEntries.current = earlyEntries; });
  const retainedPagesRef = useRef(new Map<string, ReactNode>());
  const scrollPositionsRef = useRef(new Map<string, number>());
  const detailOpener = useRef<{ route: string; list: HTMLElement; trigger: HTMLElement } | null>(null);
  // An editor is a dialog within its catalog. Keep the list and its scroll container mounted beneath it.
  const surfaceKey = contentCatalogSurface(pathname);
  const scrollKey = waiting ? destination : surfaceKey;

  const detailRoute = rangeDetailRoute.test(destination) ? rangeDetailRoute : templateEditorRoute.test(destination) ? templateEditorRoute : null;
  const canRetain = Boolean(detailRoute) || Boolean(retainedScreenFor(destination));
  const pages = retainedPagesRef.current;
  const retainedPage = pages.get(destination);
  if (retainedPage && detailRoute) {
    pages.delete(destination);
    pages.set(destination, retainedPage);
  } else if (canRetain && !retainedPage) {
    const page = createPage(destination);
    // The Next.js child slot follows the active route even when its parent is hidden.
    if (page != null) {
      pages.set(destination, page);
      if (detailRoute) {
        const related = [...pages.keys()].filter(route => detailRoute.test(route));
        if (related.length > RETAINED_DETAIL_LIMIT) pages.delete(related[0]);
      }
    }
  }

  useEffect(() => {
    const main = document.querySelector('.admin-main-content');
    function rememberOpener(event: Event) {
      const trigger = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-detail-opener]') : null;
      const list = trigger?.closest<HTMLElement>('[data-route]');
      if (trigger && list?.dataset.route) detailOpener.current = { route: list.dataset.route, list, trigger };
    }
    main?.addEventListener('click', rememberOpener, true);
    return () => main?.removeEventListener('click', rememberOpener, true);
  }, []);

  useEffect(() => {
    const saved = detailOpener.current;
    if (!saved || pathname.startsWith(`${saved.route}/`)) return;
    if (pathname !== saved.route) { detailOpener.current = null; return; }
    const frame = requestAnimationFrame(() => {
      const opener = saved.trigger.isConnected ? saved.trigger : document.getElementById(saved.trigger.id);
      const target = opener && saved.list.contains(opener) && !opener.matches(':disabled') && opener.getClientRects().length
        ? opener : saved.list.querySelector<HTMLElement>('input[type="search"]');
      target?.focus({ preventScroll: true });
      detailOpener.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [pathname]);

  useEffect(() => {
    const scrollContainer = document.querySelector<HTMLElement>('.admin-main-content');

    if (!scrollContainer) {
      return;
    }

    const rememberScrollPosition = () => {
      scrollPositionsRef.current.set(scrollKey, scrollContainer.scrollTop);
    };

    rememberScrollPosition();
    scrollContainer.addEventListener('scroll', rememberScrollPosition, { passive: true });

    return () => {
      scrollContainer.removeEventListener('scroll', rememberScrollPosition);
    };
  }, [scrollKey]);

  useLayoutEffect(() => {
    const scrollContainer = document.querySelector<HTMLElement>('.admin-main-content');

    if (!scrollContainer) {
      return;
    }

    scrollContainer.scrollTop = scrollPositionsRef.current.get(scrollKey) ?? 0;
  }, [scrollKey]);

  return (
    <>
      {[...pages.entries()].map(([route, page]) => (
        <RetainedAdminPage active={route === destination} awaitingRoute={route === destination && waiting} key={route} route={route} page={page} query={route === destination ? displayedQuery : undefined} />
      ))}
      {earlyEntries.map(route => {
        const active = route === destination;
        const entryQuery = route === pathname ? query : displayedQuery;
        const Entry = moduleEntries[route as keyof typeof moduleEntries];
        const page = <Entry routeReady={active && !waiting} initialQuery={entryQuery.toString()} kind={route.endsWith('/practice') ? 'practice' : 'assessment'} />;
        return <RetainedAdminPage key={route} route={route} active={active} awaitingRoute={active && waiting} query={entryQuery} page={page} />;
      })}
      {!pages.has(pathname) && !earlyEntries.includes(pathname) ? (
        <RetainedAdminPage active={!waiting} key={surfaceKey} surfaceKey={surfaceKey} route={pathname} page={children} />
      ) : null}
    </>
  );
});
