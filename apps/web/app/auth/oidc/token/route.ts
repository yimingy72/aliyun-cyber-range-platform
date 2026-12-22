import {
  normalizePublicHttpUrl,
  readServerRuntimePublicConfig,
  resolveServerInternalApiBaseUrl,
} from '@/lib/runtime-config';

export const dynamic = 'force-dynamic';

function rejected(status = 401) {
  return Response.json({ error: 'login_required', message: '登录未完成，请重新登录。' }, {
    status, headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: Request) {
  const runtimeConfig = readServerRuntimePublicConfig();
  if (runtimeConfig.authMode !== 'keycloak') return new Response(null, { status: 404 });
  const endpoint = process.env.OIDC_TOKEN_ENDPOINT?.trim();
  const secret = process.env.OIDC_UNIFIED_CLIENT_SECRET?.trim();
  const explicitRedirectUri = normalizePublicHttpUrl(process.env.OIDC_UNIFIED_WEB_REDIRECT_URI);
  const unifiedWebOrigin = normalizePublicHttpUrl(process.env['OIDC_UNIFIED_WEB_ORIGIN']);
  const platformPublicUrl = normalizePublicHttpUrl(process.env['PLATFORM_PUBLIC_URL']);
  const redirectUri = explicitRedirectUri
    || (unifiedWebOrigin ? `${unifiedWebOrigin}/admin/callback` : undefined)
    || (platformPublicUrl ? `${platformPublicUrl}/admin/callback` : undefined);
  const apiBaseUrl = resolveServerInternalApiBaseUrl();
  if (!endpoint || !secret || !redirectUri || !apiBaseUrl) return rejected(503);
  if (request.headers.get('origin') !== new URL(redirectUri).origin ||
      !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
    return new Response(null, { status: 403 });
  }
  const input = await request.text();
  if (input.length > 16384) return new Response(null, { status: 413 });
  const params = new URLSearchParams(input);
  if ([...new Set(params.keys())].some(key => params.getAll(key).length !== 1)) return rejected(400);
  const grant = params.get('grant_type');
  const kind = params.get('login_kind');
  const learnerContext = params.get('learner_context');
  const state = params.get('state');
  const verifier = params.get('code_verifier');
  const body = new URLSearchParams({
    client_id: runtimeConfig.oidcClientId,
    client_secret: secret,
  });
  if (grant === 'authorization_code') {
    const code = params.get('code');
    if (!code || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || params.get('redirect_uri') !== redirectUri) {
      return rejected(400);
    }
    if ((kind !== 'staff' && kind !== 'learner' && kind !== 'browser') || !state || !/^[A-Za-z0-9._~-]{32,256}$/.test(state)
      || (kind === 'learner' ? !learnerContext || !/^[A-Za-z0-9_-]{43}$/.test(learnerContext) : learnerContext !== null)) return rejected(400);
    body.set('code', code);
    body.set('code_verifier', verifier);
    body.set('redirect_uri', redirectUri);
  } else if (grant === 'refresh_token') {
    const refreshToken = params.get('refresh_token');
    if (!refreshToken || kind !== null || learnerContext !== null || state !== null || verifier !== null) return rejected(400);
    body.set('refresh_token', refreshToken);
  } else {
    return rejected(400);
  }
  body.set('grant_type', grant);
  try {
    const response = await fetch(endpoint, {
      method: 'POST', body, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return rejected(response.status < 500 ? 401 : 503);
    const token = await response.json();
    if (typeof token?.access_token !== 'string' || !token.access_token) return rejected(503);
    // Tokens stay on this server until the API verifies their real identity and current account state.
    const verified = await fetch(new URL(grant === 'refresh_token' ? 'admin/session' : 'auth/learners/complete', `${apiBaseUrl.replace(/\/$/, '')}/`), {
      method: grant === 'refresh_token' ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token.access_token}`, ...(grant === 'authorization_code' ? { 'Content-Type': 'application/json' } : {}) },
      ...(grant === 'authorization_code' ? { body: JSON.stringify(kind === 'learner'
        ? { contextId: learnerContext, state, codeVerifier: verifier }
        : kind === 'browser' ? { browser: true, state, codeVerifier: verifier } : {}) } : {}),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!verified.ok) return rejected(verified.status < 500 ? 401 : 503);
    const result = await verified.json();
    if (grant === 'authorization_code' ? result?.ok !== true : typeof result?.id !== 'string' || !result.id) return rejected(503);
    return Response.json({
      access_token: token.access_token, refresh_token: token.refresh_token,
      id_token: token.id_token, expires_in: token.expires_in, token_type: token.token_type,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return rejected(503);
  }
}
