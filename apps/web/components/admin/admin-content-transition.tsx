'use client';

import type { ReactNode } from 'react';

type AdminContentTransitionProps = {
  pathname: string;
  surfaceKey?: string;
  children: ReactNode;
  hidden?: boolean;
  awaitingRoute?: boolean;
  testId?: string | null;
};

export function AdminContentTransition({
  pathname,
  surfaceKey = pathname,
  children,
  hidden = false,
  awaitingRoute = false,
  testId = 'admin-content-transition',
}: AdminContentTransitionProps) {
  return (
    <div
      className="admin-content-transition"
      data-route={pathname}
      data-testid={testId ?? undefined}
      hidden={hidden}
      inert={awaitingRoute || undefined}
      aria-busy={awaitingRoute || undefined}
      data-awaiting-route={awaitingRoute || undefined}
      key={surfaceKey}
    >
      {children}
    </div>
  );
}
