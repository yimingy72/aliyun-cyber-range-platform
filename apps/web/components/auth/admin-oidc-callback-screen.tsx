'use client';

import { AdminNotice } from '../admin/shared/admin-notice';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import {
  ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY,
  consumePendingAdminOidcLogin,
  exchangeAdminOidcCode,
  parseAdminOidcSessionPayload,
} from '../../lib/admin-oidc';
import { defaultAdminPath, parseAdminReturnTo } from '../../lib/admin-modules';
import { primeWorkspaceReads } from '../../lib/admin-workspace-bootstrap';
import { writeAdminSession } from '../../lib/admin-auth-storage';
import { Button } from '../ui/button';
import { AdminApiError, fetchAuthenticatedAdminProfile } from '../../lib/admin-api';
import { resolveAdminApiBaseUrl } from '../../lib/admin-api-base-url';
import { resolveAdminOidcClientId, resolveAdminOidcIssuer } from '../../lib/admin-oidc-config';

type AdminOidcCallbackScreenProps = {
  oidcIssuer?: string;
  oidcClientId?: string;
};

const expired = '此登录请求已失效，请在当前标签页重新登录。';
const rejected = '登录请求被拒绝，请重新登录。';
const unavailable = '登录服务暂不可用，请稍后重新登录。';
const storageReadFailed = '无法读取登录状态，请允许此网站使用浏览器存储后重新登录。';
const storageWriteFailed = '无法保存登录状态，请重新登录。';

function startCallback(issuer: string, clientId: string, code: string | undefined, state: string | undefined, providerFailure: string | null) {
  const pendingLogin = state ? consumePendingAdminOidcLogin(state) : null;
  const target = pendingLogin && 'returnTo' in pendingLogin ? pendingLogin.returnTo : undefined;
  const returnTo = parseAdminReturnTo(target) ? target : undefined;
  if (!pendingLogin) return { returnTo, result: expired };
  if (providerFailure) return { returnTo, result: providerFailure };
  if (!code) return { returnTo, result: expired };
  return {
    returnTo,
    result: exchangeAdminOidcCode({
      issuer, clientId, redirectUri: `${window.location.origin}/admin/callback`, code, ...pendingLogin,
    }),
  };
}

export function AdminOidcCallbackScreen({ oidcIssuer, oidcClientId }: AdminOidcCallbackScreenProps) {
  const effectiveOidcIssuer = resolveAdminOidcIssuer(oidcIssuer);
  const effectiveOidcClientId = resolveAdminOidcClientId(oidcClientId);
  const { replace } = useRouter();
  const searchParams = useSearchParams();
  const code = searchParams.get('code')?.trim();
  const state = searchParams.get('state')?.trim();
  const providerError = searchParams.get('error');
  const providerFailure = providerError === 'server_error' || providerError === 'temporarily_unavailable'
    ? unavailable : providerError !== null ? rejected : null;
  const callbackKey = JSON.stringify([effectiveOidcIssuer, effectiveOidcClientId, code, state, providerFailure]);
  const attempt = useRef<{ key: string; callback: ReturnType<typeof startCallback> } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string; returnTo?: string } | null>(null);

  useEffect(() => {
    let active = true;
    let returnTo: string | undefined;
    function fail(message: string) {
      if (active) setFailure({ key: callbackKey, message, returnTo });
    }

    function superseded() {
      try {
        if (!window.sessionStorage.getItem(ADMIN_OIDC_PENDING_LOGIN_STORAGE_KEY)) return false;
        returnTo = undefined;
        fail(expired);
      } catch {
        fail(storageReadFailed);
      }
      return true;
    }

    async function finishLogin() {
      if (attempt.current?.key !== callbackKey) {
        try {
          // Replayed effects share the exchange because the pending credentials are single use.
          attempt.current = { key: callbackKey, callback: startCallback(effectiveOidcIssuer, effectiveOidcClientId, code, state, providerFailure) };
        } catch {
          fail(storageReadFailed);
          return;
        }
      }
      const callback = attempt.current.callback;
      returnTo = callback.returnTo;
      const result = await callback.result;
      if (!active) return;
      if (typeof result === 'string') {
        fail(result);
        return;
      }
      if (superseded()) return;
      if (!result.ok) {
        fail([400, 401, 403].includes(result.status) ? rejected : unavailable);
        return;
      }

      const session = parseAdminOidcSessionPayload(result.tokens);
      if (!session) {
        fail(unavailable);
        return;
      }
      const apiBaseUrl = resolveAdminApiBaseUrl();
      session.profile = await fetchAuthenticatedAdminProfile(apiBaseUrl, session.token);
      if (!active || superseded()) return;
      try {
        const stored = writeAdminSession(session);
        if (!stored) {
          fail(storageWriteFailed);
          return;
        }
        primeWorkspaceReads(apiBaseUrl, stored, session.profile);
      } catch {
        fail(storageWriteFailed);
        return;
      }
      replace(returnTo
        ? `/admin?${new URLSearchParams({ returnTo })}`
        : defaultAdminPath(session.profile));
    }

    void finishLogin().catch(error => {
      if (active && !superseded()) {
        fail(error instanceof AdminApiError && [401, 403].includes(error.status) ? rejected : unavailable);
      }
    });

    return () => {
      active = false;
    };
  }, [callbackKey, code, effectiveOidcClientId, effectiveOidcIssuer, providerFailure, replace, state]);

  if (!failure || failure.key !== callbackKey) {
    return null;
  }

  const retryHref = failure.returnTo ? `/admin/login?${new URLSearchParams({ returnTo: failure.returnTo })}` : '/admin/login';

  return (
    <main className="admin-login-shell">
      <div className="admin-login-layout">
        <section aria-labelledby="admin-login-title" className="admin-login-card">
          <header className="admin-login-copy">
            <h1 className="admin-login-title" id="admin-login-title">综合靶场平台</h1>
            <p className="admin-login-description">重新登录可继续访问原页面。</p>
          </header>
          <div className="admin-login-form">
            <AdminNotice tone="error">{failure.message}</AdminNotice>
            <Button asChild className="admin-login-command" size="lg">
              <Link href={retryHref}>重新登录</Link>
            </Button>
          </div>
        </section>
      </div>
    </main>
  );
}
