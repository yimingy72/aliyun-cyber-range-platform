'use client';

import { memo, useEffect, useState, type ComponentType } from 'react';

import { AdminRoutePlaceholder } from './content-activity';
import { AsyncContentState } from './async-content-state';

export function deferAdminScreen<Props extends object>(load: () => Promise<ComponentType<Props>>, renderLoading = AdminRoutePlaceholder) {
  let resolved: ComponentType<Props> | null = null;
  let pending: Promise<ComponentType<Props>> | null = null;

  function preload() {
    pending ??= load().then(component => resolved = component, error => { pending = null; throw error; });
    return pending;
  }

  function DeferredAdminScreen(props: Props) {
    const [Screen, setScreen] = useState(() => resolved);
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);

    useEffect(() => {
      if (Screen || failure) return;
      let current = true;
      // Show the ready screen immediately; the shell already provides the loading frame.
      void preload().then(component => { if (current) setScreen(() => component); }, error => { if (current) setFailure({ error }); });
      return () => { current = false; };
    }, [Screen, failure]);

    if (failure) return <div className="admin-workbench-surface">
      <AsyncContentState variant="error" title="页面加载失败" description="无法加载页面资源，请检查网络后重试。" onRetry={() => setFailure(null)} />
    </div>;
    const Loading = renderLoading;
    return Screen ? <Screen {...props} /> : <Loading />;
  }

  return Object.assign(memo(DeferredAdminScreen), { preload });
}
