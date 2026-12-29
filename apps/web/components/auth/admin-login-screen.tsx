'use client';

import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { AdminNotice } from '../admin/shared/admin-notice';
import { Button } from '../ui/button';
import { parseAdminReturnTo } from '../../lib/admin-modules';
import { buildAdminOidcAuthorizeUrl, clearPendingAdminOidcLogin, consumePendingAdminOidcLogin, writePendingAdminOidcLogin } from '../../lib/admin-oidc';
import { resolveAdminOidcClientId, resolveAdminOidcIssuer } from '../../lib/admin-oidc-config';
import { isKeycloakAuthMode } from '../../lib/runtime-config';

export function AdminAuthShell({ description, children }: { description: string; children: ReactNode }) {
  return (
    <main className="admin-login-shell">
      <div className="admin-login-layout">
        <section aria-labelledby="admin-login-title" className="admin-login-card">
          <header className="admin-login-copy">
            <h1 className="admin-login-title" id="admin-login-title">综合靶场平台</h1>
            <p className="admin-login-description">{description}</p>
          </header>
          <div className="admin-login-form">{children}</div>
        </section>
      </div>
    </main>
  );
}

export function AdminLoginScreen({ oidcIssuer, oidcClientId }: { oidcIssuer?: string; oidcClientId?: string }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void buildAdminOidcAuthorizeUrl({
      issuer: resolveAdminOidcIssuer(oidcIssuer),
      clientId: resolveAdminOidcClientId(oidcClientId),
      redirectUri: `${window.location.origin}/admin/callback`,
    }).then((authorization) => {
      if (!active) return;
      const url = new URL(authorization.url);
      const unified = isKeycloakAuthMode();
      if (unified) url.searchParams.set('prompt', 'login');
      const restart = new URLSearchParams(window.location.hash?.slice(1)).get('restart');
      const previousLogin = unified && restart ? consumePendingAdminOidcLogin(restart) : null;
      const returnTo = new URLSearchParams(window.location.search).get('returnTo')
        ?? (previousLogin?.kind === 'browser' ? previousLogin.returnTo : undefined);
      writePendingAdminOidcLogin({
        ...authorization, kind: unified ? 'browser' : 'staff',
        returnTo: returnTo && parseAdminReturnTo(returnTo) ? returnTo : undefined,
      });
      window.location.replace(url.toString());
    }).catch(() => {
      if (!active) return;
      clearPendingAdminOidcLogin();
      setFailed(true);
    });
    return () => { active = false; };
  }, [attempt, oidcClientId, oidcIssuer]);

  return (
    <AdminAuthShell description="使用平台账号登录。">
      {failed ? (
        <>
          <AdminNotice tone="error">登录暂不可用，请重试。</AdminNotice>
          <Button onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>重试</Button>
        </>
      ) : <p className="text-sm text-muted-foreground" role="status" aria-busy="true">正在连接登录服务…</p>}
    </AdminAuthShell>
  );
}
