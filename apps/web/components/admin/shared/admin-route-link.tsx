'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createContext, useContext, useMemo, type ComponentProps } from 'react';

type NavigationOptions = { replace?: boolean; scroll?: boolean };
export const AdminRouteIntentContext = createContext<((href: string, options: NavigationOptions) => boolean) | null>(null);

export function AdminRouteLink({ href, replace, scroll, onNavigate, prefetch, ...props }: ComponentProps<typeof Link>) {
  const navigate = useContext(AdminRouteIntentContext);
  // The shell owns prefetch and navigation. Row links only need browser anchor
  // semantics and the shared router, without a separate Next subscription per cell.
  if (navigate && typeof href === 'string' && href.startsWith('/admin/') &&
    !('as' in props || 'locale' in props || 'shallow' in props || 'legacyBehavior' in props || 'passHref' in props || 'unstable_dynamicOnHover' in props)) {
    const { onClick, ...anchor } = props;
    return <a {...anchor} href={href} data-admin-route-intent="" onClick={event => {
      onClick?.(event);
      const link = event.currentTarget;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey ||
        (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
      onNavigate?.({ preventDefault: () => event.preventDefault() });
      if (!event.defaultPrevented && navigate(href, { replace, scroll })) event.preventDefault();
    }} />;
  }
  return <Link {...props} href={href} replace={replace} scroll={scroll} prefetch={false} data-admin-route-intent=""
    onNavigate={event => {
      let handled = false;
      onNavigate?.({ preventDefault() { handled = true; event.preventDefault(); } });
      if (!handled && typeof href === 'string' && navigate?.(href, { replace, scroll })) event.preventDefault();
    }} />;
}

export function useAdminRouter() {
  const router = useRouter();
  const navigate = useContext(AdminRouteIntentContext);
  return useMemo(() => navigate ? { ...router,
    push(href: string, options?: { scroll?: boolean }) {
      if (!navigate(href, options ?? {})) router.push(href, options);
    },
    replace(href: string, options?: { scroll?: boolean }) {
      if (!navigate(href, { ...options, replace: true })) router.replace(href, options);
    },
  } : router, [navigate, router]);
}
