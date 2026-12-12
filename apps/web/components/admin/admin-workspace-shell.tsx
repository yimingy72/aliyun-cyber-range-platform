'use client';

import { LearnerTaskNavigationContext, type LearnerTaskNavigation } from './theory/learner-task-navigation';
import { AdminNotice } from './shared/admin-notice';
import type { ComponentProps, ReactNode, PointerEvent } from 'react';
import dynamic from 'next/dynamic';
import { AdminRouteIntentContext, AdminRouteLink as Link } from './shared/admin-route-link';
import { AdminRoutePlaceholder, AdminRouteTitleContext, ContentActivity } from './shared/content-activity';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from 'react';
import { BookOpen, ClipboardList, Boxes, ChevronRight, FileText, House, Layers, LayoutGrid, MenuIcon, Receipt, Server, Settings, ShieldCheck, CircleUserRound, KeyRound, LogOut, Users, Workflow } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import {
  buildAdminOidcLogoutUrl,
  clearPendingAdminOidcLogin,
  parseAdminOidcSessionPayload,
  readAdminOidcTokenExpiresAt,
  refreshAdminOidcToken,
} from '../../lib/admin-oidc';
import { resolveAdminOidcClientId, resolveAdminOidcIssuer } from '../../lib/admin-oidc-config';
import {
  invalidateAdminSessionForLogout,
  readAdminSession,
  writeAdminSession,
} from '../../lib/admin-auth-storage';
import { AdminScreenCacheProvider, type AdminScreenCacheContextValue } from '../../lib/admin-screen-cache';
import { AdminPageCache, isClientDirectory, isDirectAdminEntry, preloadAdminScreen } from './admin-page-cache';
import { contentCatalogSurface } from '../../lib/teaching-content-paths';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { confirmAdminNavigation } from './use-unsaved-changes';
import { PlatformThemeMenu } from './platform-theme-menu';
import { PlatformBrand } from './platform-brand';
import { useAdminSession } from './use-admin-session';
import { fetchAuthenticatedAdminProfile } from '@/lib/admin-api';
import { resolveAdminApiBaseUrl } from '@/lib/admin-api-base-url';
import { readInstanceSource } from '@/lib/instance-list-source';
import { SESSION_REFRESH_BUFFER_MS } from '@/lib/admin-workspace-bootstrap';
import { CloudWorkspaceProvider, useCloudWorkspace } from './cloud-workspace-provider';
import { adminAreaTone, allowsMissingWorkspace, canAccessAdminPath, defaultAdminPath, moduleLinks, moduleFromPath, moduleTones, navigationForModule, parseAdminReturnTo } from '@/lib/admin-modules';
import './admin-workspace-shell.css';

const AccountPasswordDialog = dynamic(() => import('./account-password-dialog').then(module => module.AccountPasswordDialog));

type AdminWorkspaceShellProps = {
  children: ReactNode;
};

interface AdminNavigationItem {
  href: string;
  label: string;
  shortLabel: string;
  icon: typeof Boxes;
  requiresAdmin?: boolean;
}

type AdminNavigationProps = {
  items: readonly AdminNavigationItem[];
  pathname: string;
  pendingHref: string | null;
  className?: string;
  workbench?: boolean;
};

const NAV_ICONS = {
  '/admin/image-center': Layers,
  '/admin/instances': Server,
  '/admin/scenarios': Workflow,
  '/admin/ranges': Boxes,
  '/admin/users': Users,
  '/admin/billing': Receipt,
  '/admin/billing/classes': Receipt,
  '/admin/teaching/billing': Receipt,
  '/admin/workbench': House,
  '/admin/workbench/accounts': Users,
  '/admin/workbench/roles': ShieldCheck,
  '/admin/workbench/audit': FileText,
  '/admin/workbench/settings': Settings,
  '/admin/teaching/classes': Users,
  '/admin/teaching/learners': Users,
  '/admin/teaching/teachers': Users,
  '/admin/teaching/papers': FileText,
  '/admin/teaching/questions': BookOpen,
  '/admin/teaching/tasks': ClipboardList,
  '/admin/teaching/instances': Server,
  '/admin/teaching/ranges': Boxes,
  '/admin/assessment': ClipboardList,
  '/admin/assessment/practice': Boxes,
  '/admin/assessment/records': Receipt,
} as const;

const MODULE_ICONS = {
  workbench: LayoutGrid,
  range: Layers,
  teaching: Users,
  assessment: ClipboardList,
};

const ROUTE_PREVIEW_DELAY_MS = 80;
// One related list per source. The active list gets the network and the main thread first.
const relatedDirectory: Record<string, string> = {
  '/admin/workbench/accounts': '/admin/workbench',
  '/admin/workbench/roles': '/admin/workbench/accounts',
  '/admin/scenarios': '/admin/ranges',
  '/admin/instances': '/admin/ranges',
  '/admin/ranges': '/admin/instances',
  '/admin/teaching/classes': '/admin/teaching/tasks',
  '/admin/teaching/papers': '/admin/teaching/tasks',
  '/admin/assessment': '/admin/assessment/practice',
  '/admin/assessment/practice': '/admin/assessment',
};

function routeLink(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLAnchorElement>('a[data-admin-route-intent]') : null;
}

function loginHrefForPage(pathname: string) {
  const { search, hash } = window.location;
  const returnTo = `${pathname}${search ?? ''}${hash ?? ''}`;
  return parseAdminReturnTo(returnTo) ? `/admin/login?${new URLSearchParams({ returnTo })}` : '/admin/login';
}

function isNavigationItemActive(pathname: string, href: string) {
  if (pathname === '/admin/teaching/imports' || pathname.startsWith('/admin/teaching/imports/')) return href === '/admin/teaching/learners';
  if (pathname === '/admin/settings/cloud') return href === '/admin/workbench/settings';
  if (href === '/admin/assessment' && ['/admin/assessment/records', '/admin/assessment/practice'].includes(pathname)) return false;
  if (href === '/admin' || href === '/admin/workbench') {
    return pathname === href;
  }

  return pathname === href || pathname.startsWith(`${href}/`);
}

function RelatedInstanceLink({ href, ...props }: ComponentProps<typeof Link>) {
  const source = readInstanceSource(useSearchParams().get('source'));
  return <Link {...props} href={source === 'all' ? href : `${href}?source=${source}`} />;
}

function AdminNavigation({ items, pathname, pendingHref, className, workbench = false }: AdminNavigationProps) {
  const renderLinks = (links: readonly AdminNavigationItem[]) =>
      links.map((item) => {
        const isActive = isNavigationItemActive(pathname, item.href);
        const isPending = pendingHref === item.href;
        const NavLink = (pathname === '/admin/instances' && item.href === '/admin/ranges') ||
          (pathname === '/admin/ranges' && item.href === '/admin/instances') ? RelatedInstanceLink : Link;

        return (
          <NavLink
            key={item.href}
            data-slot="admin-navigation-item"
            aria-busy={isPending || undefined}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'flex min-h-10 items-center gap-3 rounded-md border border-transparent px-2.5 py-2 text-sm transition-[background-color,border-color,color,transform] duration-150 active:translate-y-px',
              isActive
                ? 'border-border bg-accent text-accent-foreground'
                : 'text-foreground hover:bg-muted',
            )}
            data-pending={isPending || undefined}
            href={item.href}
            prefetch={false}
            scroll={false}
          >
            <span
              className={cn(
                'admin-nav-short-label grid size-7 shrink-0 place-items-center rounded-md bg-muted text-[10px] font-bold text-muted-foreground',
                isActive && 'bg-card text-accent-foreground',
              )}
            >
              {item.shortLabel}
            </span>
            <item.icon aria-hidden="true" className="cel-nav-icon hidden size-[19px] shrink-0" />
            <span className="min-w-0 font-semibold">{workbench && item.href === '/admin/workbench' ? '工作台总览' : item.label}</span>
            {isActive && <ChevronRight aria-hidden="true" className="cel-nav-icon ml-auto hidden size-4" />}
          </NavLink>
        );
      });

  const groups = [
    { label: '我的工作台', links: items.filter(item => item.href === '/admin/workbench') },
    { label: '平台管理', links: items.filter(item => item.href !== '/admin/workbench') },
  ];

  return (
    <nav aria-label="后台导航" className={cn('grid content-start gap-1.5', className)}>
      {workbench ? groups.filter(group => group.links.length > 0).map(({ label, links }) => (
        <div className="workbench-nav-group" key={label} role="group" aria-label={label}>
          <span className="workbench-nav-caption" aria-hidden="true">{label}</span>
          {renderLinks(links)}
        </div>
      )) : renderLinks(items)}
    </nav>
  );
}

const clockDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
const clockWeekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'long' });
const clockTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function WorkbenchClock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    let timer: number;
    const update = () => {
      window.clearTimeout(timer);
      const current = new Date();
      setNow(current);
      timer = window.setTimeout(update, 60000 - current.getTime() % 60000);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, []);
  return <time className="admin-topbar-clock" dateTime={now?.toISOString()}>{now && <>{clockDate.format(now)} {clockWeekday.format(now)} <span>{clockTime.format(now)}</span></>}</time>;
}

export function AdminWorkspaceShell({ children }: AdminWorkspaceShellProps) {
  const pathname = usePathname();
  if (pathname === '/admin/login' || pathname === '/admin/callback') return <AdminWorkspaceShellContent>{children}</AdminWorkspaceShellContent>;
  return <CloudWorkspaceProvider><AdminWorkspaceShellContent>{children}</AdminWorkspaceShellContent></CloudWorkspaceProvider>;
}

function AdminWorkspaceShellContent({ children }: AdminWorkspaceShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const session = useAdminSession();
  const cloudWorkspace = useCloudWorkspace();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const isWorkspaceAdmin = cloudWorkspace?.profile?.isPlatformManager === true;
  const isSettings = pathname === '/admin/workbench/settings' || pathname === '/admin/settings/cloud';
  const oidcIssuer = resolveAdminOidcIssuer();
  const oidcClientId = resolveAdminOidcClientId();
  const isLoginRoute = pathname === '/admin/login';
  const isCallbackRoute = pathname === '/admin/callback';
  const isTopologyEditorRoute = /^\/admin\/scenarios\/[^/]+$/.test(pathname);
  const [isNavigationOpen, setIsNavigationOpen] = useState(false);
  const [intentHref, showDestination] = useOptimistic(pathname);
  const [routing, startNavigation] = useTransition();
  const routingRef = useRef(routing);
  routingRef.current = routing;
  const displayPath = intentHref.split(/[?#]/, 1)[0]!;
  const pendingHref = displayPath !== pathname ? displayPath : null;
  const [isRenewingSession, setIsRenewingSession] = useState(false);
  const renewalTimeoutRef = useRef<number | null>(null);
  const renewingRef = useRef(false);
  const loggingOutRef = useRef(false);
  const hasRenderedWorkspaceRef = useRef(false);
  const routePreviewTimer = useRef<number | undefined>(undefined);
  const navigationCache = useRef<AdminScreenCacheContextValue | null>(null);
  const preparedRoutes = useRef(new Map<string, number>());
  const navigationProfile = cloudWorkspace?.profile?.id === session.profile?.id ? cloudWorkspace?.profile : session.profile;
  const workspaceId = cloudWorkspace?.workspace?.id;
  const navigationContext = useMemo(() => ({ workspaceId }), [workspaceId]);
  const availableModuleLinks = useMemo(() => moduleLinks(navigationProfile, navigationContext), [navigationProfile, navigationContext]);
  const pageTone = useMemo(() => adminAreaTone(displayPath), [displayPath]);
  const routeModule = moduleFromPath(displayPath);
  const currentModule = availableModuleLinks.find(link => link.module === routeModule)?.module ?? availableModuleLinks[0]?.module;
  const navigationTone = moduleTones[currentModule ?? 'workbench'];
  const pathAllowed = canAccessAdminPath(navigationProfile, pathname, navigationContext);
  const visibleNavigationItems = useMemo(() => (currentModule ? navigationForModule(currentModule, navigationProfile, navigationContext) : [])
    .map(item => ({ ...item, icon: NAV_ICONS[item.href as keyof typeof NAV_ICONS] ?? Boxes })), [currentModule, navigationProfile, navigationContext]);
  const hideEmptyNavigation = Boolean(cloudWorkspace?.profile && cloudWorkspace.profile.id === session.profile?.id
    && visibleNavigationItems.length === 0);
  const showModuleShell = availableModuleLinks.length > 0 && (!isTopologyEditorRoute || Boolean(pendingHref));
  const isWorkbenchShell = routeModule === 'workbench' && currentModule === 'workbench' && !hideEmptyNavigation;
  const [activeTask, setActiveTask] = useState<LearnerTaskNavigation | null>(null);
  const isTaskDetail = /^\/admin\/assessment\/(?!records$|practice$)[^/]+$/.test(pathname);
  const navigationPath = !pendingHref && isTaskDetail
    ? activeTask?.pathname === pathname
      ? activeTask.kind === 'practice' ? '/admin/assessment/practice' : '/admin/assessment'
      : ''
    : displayPath;
  const routeTitle = displayPath === '/admin/workbench' ? (isWorkspaceAdmin ? '平台工作台' : '工作台')
    : displayPath === '/admin/teaching/classes' ? '班级管理'
    : displayPath === '/admin/teaching/learners' ? '学员管理'
    : displayPath === '/admin/account' ? '个人账号'
    : visibleNavigationItems.find(item => isNavigationItemActive(displayPath, item.href))?.label;
  const directEntry = pendingHref && isDirectAdminEntry(intentHref) && cloudWorkspace?.isReady && !cloudWorkspace.isSwitching &&
    (workspaceId || allowsMissingWorkspace(pendingHref)) && canAccessAdminPath(navigationProfile, pendingHref, navigationContext) ? pendingHref : undefined;
  const waitingForDestination = Boolean(pendingHref && !directEntry && contentCatalogSurface(pathname) !== contentCatalogSurface(displayPath));
  const tokenExpiresAt = useMemo(() => session.token ? readAdminOidcTokenExpiresAt(session.token) : null, [session.token]);
  const access = useMemo(() => JSON.stringify([navigationProfile?.role, navigationProfile?.rbacMode, navigationProfile?.modules, navigationProfile?.permissions,
    navigationProfile?.isPlatformManager, navigationProfile?.cloudWorkspaceId, navigationProfile?.permissionGrants,
    navigationProfile?.learnerLogin?.classId, navigationProfile?.currentClass?.expiresAt]), [navigationProfile]);
  const shouldRenewNow = Boolean(
    session.token &&
      session.refreshToken &&
      tokenExpiresAt !== null &&
      tokenExpiresAt - Date.now() <= SESSION_REFRESH_BUFFER_MS,
  );

  useEffect(() => {
    if (session.token && pathAllowed) {
      preloadAdminScreen(pathname);
      if (isDirectAdminEntry(pathname)) preparedRoutes.current.set(pathname, Date.now());
    }
  }, [session.token, pathname, pathAllowed]);

  const prepareDirectory = useCallback((target: URL) => {
    const cache = navigationCache.current;
    const token = session.token;
    if (!cache || !token || !navigationProfile || !cloudWorkspace?.isReady || cloudWorkspace.isSwitching || target.search || target.hash) return;
    if (!['/admin/workbench', '/admin/workbench/accounts', '/admin/ranges', '/admin/teaching/tasks', '/admin/assessment', '/admin/assessment/practice'].includes(target.pathname)) return;
    void import('./preload-directory').then(module => {
      if (navigationCache.current !== cache || readAdminSession()?.token !== token) return;
      return module.preloadDirectory(target.pathname, cache, resolveAdminApiBaseUrl(), token, navigationProfile, workspaceId).then(() => {
        if (navigationCache.current === cache) preparedRoutes.current.set(target.pathname, Date.now());
      });
    }).catch(() => undefined);
  }, [cloudWorkspace?.isReady, cloudWorkspace?.isSwitching, session.token, navigationProfile, workspaceId]);

  const preloadNavigation = useCallback((href: string) => {
    if (!cloudWorkspace?.isReady || cloudWorkspace.isSwitching) return;
    const target = new URL(href, window.location.origin);
    if (target.origin !== window.location.origin || target.pathname === pathname || !canAccessAdminPath(navigationProfile, target.pathname, navigationContext)) return;
    preloadAdminScreen(target.pathname);
    prepareDirectory(target);
    router.prefetch(target.pathname + target.search);
  }, [cloudWorkspace?.isReady, cloudWorkspace?.isSwitching, pathname, navigationProfile, navigationContext, prepareDirectory, router]);

  const related = pathname === '/admin/workbench' ? (isWorkspaceAdmin ? '/admin/workbench/accounts' :
    availableModuleLinks.find(link => link.module === 'teaching' || link.module === 'range')?.href) : relatedDirectory[pathname];
  useEffect(() => {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (!related || pendingHref || !pathAllowed || !cloudWorkspace?.isReady || cloudWorkspace.isSwitching || document.hidden ||
      connection?.saveData || connection?.effectiveType?.includes('2g') || !canAccessAdminPath(navigationProfile, related, navigationContext)) return;
    const main = document.querySelector('.admin-main-content');
    if (!main) return;
    let cancelIdle: (() => void) | undefined;
    const observer = new MutationObserver(afterList);
    function afterList() {
      const surface = main?.querySelector(`.admin-content-transition[data-route="${pathname}"]:not([hidden])`);
      if (!surface?.querySelector('tbody td[data-column-id], tbody [data-variant="empty"]')) return;
      observer.disconnect();
      const prepare = () => { if (!document.hidden) preloadNavigation(related!); };
      if (typeof window.requestIdleCallback === 'function') {
        const idle = window.requestIdleCallback(prepare);
        cancelIdle = () => window.cancelIdleCallback(idle);
      } else {
        const frame = requestAnimationFrame(prepare);
        cancelIdle = () => cancelAnimationFrame(frame);
      }
    }
    observer.observe(main, { childList: true, subtree: true });
    afterList();
    return () => { observer.disconnect(); cancelIdle?.(); };
  }, [related, pathname, pendingHref, pathAllowed, cloudWorkspace?.isReady, cloudWorkspace?.isSwitching, navigationProfile, navigationContext, preloadNavigation]);

  useEffect(() => () => window.clearTimeout(routePreviewTimer.current), [pathname]);

  function previewPointedRoute(event: PointerEvent<HTMLElement>) {
    if (event.pointerType !== 'mouse') return;
    const link = routeLink(event.target);
    if (!link || routeLink(event.relatedTarget) === link) return;
    window.clearTimeout(routePreviewTimer.current);
    routePreviewTimer.current = window.setTimeout(() => {
      if (link.isConnected) preloadNavigation(link.href);
    }, ROUTE_PREVIEW_DELAY_MS);
  }

  function cancelPointedRoute(event: PointerEvent<HTMLElement>) {
    const link = routeLink(event.target);
    if (link && routeLink(event.relatedTarget) !== link) window.clearTimeout(routePreviewTimer.current);
  }

  async function renewSession() {
    if (loggingOutRef.current || renewingRef.current || !session.refreshToken) {
      return;
    }

    renewingRef.current = true;
    setIsRenewingSession(true);

    const isCurrent = () => {
      const stored = readAdminSession();
      return !loggingOutRef.current && stored?.token === session.token && stored?.refreshToken === session.refreshToken
        && stored?.sessionGeneration === session.sessionGeneration;
    };

    try {
      const tokenResponse = await refreshAdminOidcToken({
        issuer: oidcIssuer,
        clientId: oidcClientId,
        refreshToken: session.refreshToken,
      });
      const nextSession = tokenResponse ? parseAdminOidcSessionPayload(tokenResponse) : null;

      if (!isCurrent()) {
        return;
      }

      if (!nextSession) {
        session.logout();
        router.replace(loginHrefForPage(window.location.pathname ?? pathname));
        return;
      }

      const currentSession = readAdminSession();
      if (!currentSession || currentSession.refreshToken !== session.refreshToken) {
        return;
      }

      const profile = await fetchAuthenticatedAdminProfile(resolveAdminApiBaseUrl(), nextSession.token);
      if (!isCurrent()) return;

      writeAdminSession({
        ...nextSession,
        profile,
        idToken: nextSession.idToken ?? currentSession.idToken,
        refreshToken: nextSession.refreshToken ?? currentSession.refreshToken,
        sessionGeneration: currentSession.sessionGeneration,
      });
    } catch {
      if (isCurrent()) {
        session.logout();
        router.replace(loginHrefForPage(window.location.pathname ?? pathname));
      }
    } finally {
      renewingRef.current = false;
      setIsRenewingSession(false);
    }
  }

  useEffect(() => {
    if (
      !loggingOutRef.current &&
      !isLoginRoute &&
      !isCallbackRoute &&
      session.isReady &&
      !session.token &&
      !isRenewingSession
    ) {
      router.replace(loginHrefForPage(pathname));
    }
  }, [isCallbackRoute, isLoginRoute, isRenewingSession, pathname, router, session.isReady, session.token]);

  const navigate = useCallback((href: string, options: { replace?: boolean; scroll?: boolean }) => {
    const target = parseAdminReturnTo(href);
    if (!target || !canAccessAdminPath(navigationProfile, target.pathname, navigationContext)) return false;
    window.clearTimeout(routePreviewTimer.current);
    setIsNavigationOpen(false);
    preloadAdminScreen(target.pathname);
    if (target.pathname !== window.location.pathname) prepareDirectory(target);
    const prepared = !target.search && !target.hash && Date.now() - (preparedRoutes.current.get(target.pathname) ?? 0) < 20_000;
    startNavigation(() => {
      if (prepared && options.scroll === false && !routingRef.current && target.pathname !== window.location.pathname &&
        navigationCache.current && cloudWorkspace?.isReady && !cloudWorkspace.isSwitching &&
        isClientDirectory(window.location.pathname) && isClientDirectory(target.pathname)) {
        // The page cache owns both screens and the shell restores their scroll.
        // Next's native History integration updates pathname, query and back/forward together.
        if (options.replace) window.history.replaceState(null, '', href);
        else window.history.pushState(null, '', href);
        return;
      }
      // Rendering a ready table in an optimistic lane makes the router wait for that same table twice.
      if (!prepared) showDestination(href);
      if (options.replace) router.replace(href, { scroll: options.scroll });
      else router.push(href, { scroll: options.scroll });
    });
    return true;
  }, [navigationProfile, navigationContext, prepareDirectory, router, cloudWorkspace?.isReady, cloudWorkspace?.isSwitching, showDestination, startNavigation]);

  useEffect(() => {
    if (renewalTimeoutRef.current !== null) {
      window.clearTimeout(renewalTimeoutRef.current);
      renewalTimeoutRef.current = null;
    }

    if (isLoginRoute || isCallbackRoute || !session.isReady || !session.token || !session.refreshToken || !tokenExpiresAt) {
      return;
    }

    if (shouldRenewNow) {
      void renewSession();
      return;
    }

    const delay = Math.max(tokenExpiresAt - Date.now() - SESSION_REFRESH_BUFFER_MS, 0);
    renewalTimeoutRef.current = window.setTimeout(() => {
      void renewSession();
    }, delay);

    const handleWindowFocus = () => {
      const currentExpiresAt = session.token ? readAdminOidcTokenExpiresAt(session.token) : null;

      if (
        session.refreshToken &&
        currentExpiresAt !== null &&
        currentExpiresAt - Date.now() <= SESSION_REFRESH_BUFFER_MS
      ) {
        void renewSession();
      }
    };

    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('visibilitychange', handleWindowFocus);

    return () => {
      if (renewalTimeoutRef.current !== null) {
        window.clearTimeout(renewalTimeoutRef.current);
        renewalTimeoutRef.current = null;
      }

      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('visibilitychange', handleWindowFocus);
    };
  }, [
    isCallbackRoute,
    isLoginRoute,
    oidcClientId,
    oidcIssuer,
    session.isReady,
    session.refreshToken,
    session.token,
    shouldRenewNow,
    tokenExpiresAt,
  ]);

  function logoutFromPlatform() {
    if (loggingOutRef.current) {
      return;
    }

    loggingOutRef.current = true;
    const logoutUrl = buildAdminOidcLogoutUrl({
      issuer: oidcIssuer,
      clientId: oidcClientId,
      postLogoutRedirectUri: `${window.location.origin}/admin/login`,
      idTokenHint: session.idToken,
    });

    invalidateAdminSessionForLogout();
    clearPendingAdminOidcLogin();
    window.location.assign(logoutUrl);
  }

  if (isLoginRoute || isCallbackRoute) {
    return <>{children}</>;
  }

  if (!session.isReady) {
    return <AdminRoutePlaceholder label="正在恢复管理会话" />;
  }

  if ((isRenewingSession || shouldRenewNow) && !hasRenderedWorkspaceRef.current) {
    return <AdminRoutePlaceholder label="正在续期管理会话" />;
  }

  if (!session.token) {
    hasRenderedWorkspaceRef.current = false;
    return null;
  }

  hasRenderedWorkspaceRef.current = true;

  return (
    <AdminRouteIntentContext.Provider value={navigate}>
    <AdminRouteTitleContext.Provider value={routeTitle}>
    <div
      className="admin-workspace"
      data-area-tone={navigationTone}
      data-route-in-flight={routing || Boolean(pendingHref) || undefined}
      data-topology-editor={isTopologyEditorRoute && !pendingHref ? 'true' : undefined}
      data-navigation={hideEmptyNavigation ? 'empty' : undefined}
      data-module-shell={showModuleShell ? '' : undefined}
      data-workbench-shell={isWorkbenchShell ? '' : undefined}
      onPointerOver={previewPointedRoute}
      onPointerOut={cancelPointedRoute}
      onFocusCapture={event => {
        const link = routeLink(event.target);
        if (link?.matches(':focus-visible')) preloadNavigation(link.href);
      }}
    >
      {!hideEmptyNavigation ? <aside className="admin-sidebar bg-card text-card-foreground">
        <div className="border-b border-border px-5 py-[18px]" data-testid="admin-sidebar-brand">
          {isWorkbenchShell && availableModuleLinks.some(link => link.module === 'workbench' && link.href === '/admin/workbench') ? (
            <Link className="workbench-brand-link" href="/admin/workbench" aria-label="综合靶场平台首页" prefetch={false} scroll={false}>
              <PlatformBrand />
            </Link>
          ) : <PlatformBrand />}
        </div>
        <AdminNavigation
          className="px-3 pb-4"
          items={visibleNavigationItems}
          pathname={navigationPath}
          pendingHref={pendingHref}
          workbench={isWorkbenchShell}
        />
      </aside> : null}

      <div className="admin-main-shell">
        <header className="admin-topbar admin-topbar-compact">
          <div className="flex w-full items-center justify-between gap-3">
            {!hideEmptyNavigation ? <Sheet onOpenChange={setIsNavigationOpen} open={isNavigationOpen}>
              <SheetTrigger asChild>
                <Button aria-label="打开导航" className="lg:hidden" size="icon" type="button" variant="outline">
                  <MenuIcon aria-hidden="true" />
                </Button>
              </SheetTrigger>
              <SheetContent
                aria-describedby={undefined}
                className="data-[side=left]:w-[min(19rem,calc(100vw-2rem))] overflow-y-auto p-0"
                data-area-tone={navigationTone}
                side="left"
              >
                <SheetHeader className="border-b border-border px-5 py-4">
                  <SheetTitle className="leading-none">
                    <PlatformBrand compact />
                  </SheetTitle>
                </SheetHeader>
                <nav aria-label="业务模块" className="admin-mobile-module-nav">
                  {availableModuleLinks.map(link => {
                    const Icon = MODULE_ICONS[link.module];
                    return <Link key={link.module} href={link.href} data-area-tone={moduleTones[link.module]}
                      aria-current={currentModule === link.module ? 'page' : undefined} prefetch={false} scroll={false}>
                      <Icon aria-hidden="true" className="size-[18px] shrink-0" />{link.label}
                    </Link>;
                  })}
                </nav>
                <AdminNavigation
                  className="px-3 py-4"
                  items={visibleNavigationItems}
                  pathname={navigationPath}
                  pendingHref={pendingHref}
                />
              </SheetContent>
            </Sheet> : <PlatformBrand compact />}

            {availableModuleLinks.length > 0 ? <nav aria-label="业务模块" className="cel-breadcrumb admin-module-nav">
              {availableModuleLinks.map((link) => {
                const Icon = MODULE_ICONS[link.module];
                return (
                  <Link key={link.module} data-area-tone={moduleTones[link.module]}
                    aria-busy={pendingHref === link.href || undefined} aria-current={currentModule === link.module ? 'page' : undefined} href={link.href}
                    prefetch={false} scroll={false}>
                    <Icon aria-hidden="true" className="admin-module-icon hidden shrink-0" />
                    {link.label}
                  </Link>
                );
              })}
            </nav> : null}
            <div className="admin-topbar-meta ml-auto">
              {isRenewingSession ? <ContentActivity label="正在续期管理会话" /> : null}
              <WorkbenchClock />
              <PlatformThemeMenu tone={navigationTone} />
              {session.profile && <div aria-label="当前登录用户" className="flex"><DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button id="admin-account-menu" aria-label={session.profile.username} data-account-menu-trigger="" title={session.profile.username} type="button" size="sm" variant="outline">
                    <CircleUserRound aria-hidden="true" /><span className="max-w-[clamp(5rem,15vw,16rem)] truncate">{session.profile.username}</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" aria-label="账号菜单" data-area-tone={navigationTone}>
                  <DropdownMenuItem onSelect={() => setPasswordOpen(true)}><KeyRound />修改密码</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => confirmAdminNavigation(logoutFromPlatform)}><LogOut />退出登录</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu></div>}
            </div>
          </div>
        </header>
        {passwordOpen && <AccountPasswordDialog key={session.profile?.id} open onOpenChange={setPasswordOpen} returnFocusId="admin-account-menu" />}

        <div className="admin-main-content-shell">
          <section className="admin-main-content" data-area-tone={pageTone} data-route-pending={waitingForDestination || undefined} data-module={currentModule}>
            {waitingForDestination && <AdminRoutePlaceholder />}
            {cloudWorkspace && !cloudWorkspace.isReady && pathname !== '/admin/account' ? <>
              {cloudWorkspace.error ? <div className="admin-workbench-surface"><AdminNotice tone="error" actions={<><Button variant="outline" onClick={cloudWorkspace.retry}>重试加载</Button>{isWorkspaceAdmin && (isSettings ? <Button variant="outline" onClick={cloudWorkspace.resetSelection}>使用登录账号默认工作空间</Button> : <Button asChild variant="outline"><Link href="/admin/workbench/settings">前往基础配置</Link></Button>)}</>}>{isWorkspaceAdmin && isSettings ? cloudWorkspace.error : isWorkspaceAdmin ? '账号配置加载失败，请重试或前往基础配置。' : '账号配置加载失败，请重试或联系管理员。'}</AdminNotice></div> : <AdminRoutePlaceholder />}
            </> : !pathAllowed ? <div className="admin-workbench-surface"><AdminNotice tone="warning">当前账号没有此页面的访问权限。</AdminNotice><Button asChild variant="outline"><Link href={defaultAdminPath(navigationProfile, navigationContext)}>返回可用页面</Link></Button></div> :
            cloudWorkspace && !cloudWorkspace.workspace && !allowsMissingWorkspace(pathname) ? <div className="admin-workbench-surface"><p className="text-sm">{isWorkspaceAdmin ? '请先完成基础配置。' : '账号尚未配置，请联系管理员。'}</p>{isWorkspaceAdmin ? <Link className="mt-4 inline-block text-sm text-primary" href="/admin/workbench/settings">前往基础配置</Link> : null}</div> :
            <AdminScreenCacheProvider navigationCache={navigationCache} key={`${navigationProfile?.id}:${session.sessionGeneration}:${access}:${cloudWorkspace?.workspace?.id ?? ''}:${cloudWorkspace?.workspace?.activeCloudAccountContextId ?? ''}`}>
              <LearnerTaskNavigationContext.Provider value={setActiveTask}>
                <AdminPageCache pathname={pathname} previewPath={directEntry} clientDirectories previewSearch={directEntry ? parseAdminReturnTo(intentHref)?.search : undefined}>{children}</AdminPageCache>
              </LearnerTaskNavigationContext.Provider>
            </AdminScreenCacheProvider>}
          </section>
        </div>
      </div>
    </div>
    </AdminRouteTitleContext.Provider>
    </AdminRouteIntentContext.Provider>
  );
}
