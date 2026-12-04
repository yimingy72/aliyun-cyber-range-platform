import { AdminRouteLink as Link } from './admin-route-link';
import type { ComponentProps } from 'react';

export function AdminQueryLink(props: Omit<ComponentProps<typeof Link>, 'href' | 'onNavigate'> & { href: string }) {
  return <Link {...props} prefetch={false} onNavigate={event => {
    const target = new URL(props.href, window.location.origin);
    if (target.origin !== window.location.origin || target.pathname !== window.location.pathname) return;
    event.preventDefault();
    window.history.pushState(null, '', props.href);
  }} />;
}
